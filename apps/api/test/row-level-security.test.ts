import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMigratedPostgres, type TestPostgres } from './support/postgres.js';

// https://www.postgresql.org/docs/18/errcodes-appendix.html
const INSUFFICIENT_PRIVILEGE = { code: '42501' };

// Tables with row-level security, and the views that stand in for the metrics objects.
const TENANT_TABLES = [
  'tenants',
  'devices',
  'enrollment_tokens',
  'users',
  'alert_rules',
  'alerts',
  'tenant_metrics',
  'tenant_metrics_1m',
  'tenant_metrics_1h',
] as const;

/** Talks to Postgres in SQL, as the roles the migration created; no application code involved. */
describe('row-level security', () => {
  let postgres: TestPostgres;
  let owner: pg.Pool;
  // One connection, so a test can check what a transaction leaves behind for the next one.
  let app: pg.Pool;
  let tenantA: { tenantId: string; deviceId: string };
  let tenantB: { tenantId: string; deviceId: string };

  beforeAll(async () => {
    postgres = await startMigratedPostgres();
    owner = new pg.Pool({ connectionString: postgres.url });
    app = new pg.Pool({ connectionString: postgres.url, options: '-c role=beacon_app', max: 1 });
    tenantA = await createTenantWithData('A');
    tenantB = await createTenantWithData('B');
  });

  afterAll(async () => {
    await app.end();
    await owner.end();
    await postgres.stop();
  });

  async function createTenantWithData(name: string) {
    const tenant = await owner.query<{ id: string }>(
      'INSERT INTO tenants (name) VALUES ($1) RETURNING id',
      [name],
    );
    const tenantId = tenant.rows[0]?.id ?? '';
    const device = await owner.query<{ id: string }>(
      `INSERT INTO devices (tenant_id, hostname, os, credential_hash)
       VALUES ($1, 'host', 'linux', $2) RETURNING id`,
      [tenantId, randomBytes(32).toString('hex')],
    );
    const deviceId = device.rows[0]?.id ?? '';
    await owner.query(
      `INSERT INTO users (tenant_id, email, password_hash, role)
       VALUES ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA', 'viewer')`,
      [tenantId, `${name.toLowerCase()}-${randomBytes(4).toString('hex')}@example.com`],
    );
    await owner.query(
      `INSERT INTO enrollment_tokens (tenant_id, token_hash, expires_at)
       VALUES ($1, $2, now() + INTERVAL '1 hour')`,
      [tenantId, randomBytes(32).toString('hex')],
    );
    // Two days apart, so the rows land in different chunks of the hypertable.
    await owner.query(
      `INSERT INTO metrics (tenant_id, device_id, received_at, cpu_percent, memory_used_bytes,
         memory_total_bytes, disk_used_bytes, disk_total_bytes)
       VALUES ($1, $2, now(), 1, 1, 2, 1, 2), ($1, $2, now() - INTERVAL '2 days', 1, 1, 2, 1, 2)`,
      [tenantId, deviceId],
    );
    await owner.query(
      `WITH rule AS (
         INSERT INTO alert_rules (tenant_id, kind, threshold) VALUES ($1, 'disk_usage', 40)
         RETURNING id
       )
       INSERT INTO alerts (tenant_id, rule_id, device_id, observed_value, opened_at)
       SELECT $1, id, $2, 50, now() FROM rule`,
      [tenantId, deviceId],
    );
    return { tenantId, deviceId };
  }

  /** Runs statements in one transaction as the app role, with `tenantId` set when given. */
  async function asApp<T>(
    tenantId: string | undefined,
    work: (client: pg.PoolClient) => Promise<T>,
  ): Promise<T> {
    const client = await app.connect();
    try {
      await client.query('BEGIN');
      if (tenantId !== undefined) {
        await client.query("SELECT set_config('beacon.tenant_id', $1, true)", [tenantId]);
      }
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      client.release();
    }
  }

  async function tenantIdsIn(client: pg.PoolClient, table: string): Promise<string[]> {
    const column = table === 'tenants' ? 'id' : 'tenant_id';
    const { rows } = await client.query<{ id: string }>(
      `SELECT DISTINCT ${column} AS id FROM ${table}`,
    );
    return rows.map((row) => row.id);
  }

  it('protects every table with row-level security, or keeps it away from the app', async () => {
    // Timescale rules out RLS on metrics (see the rollups migration): those tables must instead
    // be closed to the app entirely, and reached only through the tenant views.
    const { rows } = await owner.query<{ relname: string; has_rls: boolean; app_access: boolean }>(
      `SELECT relname,
         relrowsecurity AND relforcerowsecurity AS has_rls,
         has_table_privilege('beacon_app', oid, 'SELECT, INSERT, UPDATE, DELETE') AS app_access
       FROM pg_class
       WHERE relnamespace = 'public'::regnamespace AND relkind IN ('r', 'p') ORDER BY relname`,
    );

    expect(rows.length).toBeGreaterThan(0);
    for (const row of rows) {
      expect(
        row,
        'a new table needs ENABLE and FORCE ROW LEVEL SECURITY, or no grant to beacon_app',
      ).toSatisfy(
        (table: { has_rls: boolean; app_access: boolean }) => table.has_rls || !table.app_access,
      );
    }
    expect(rows.find((row) => row.relname === 'metrics')).toMatchObject({ app_access: false });
  });

  it('filters every view the app may read by the current tenant', async () => {
    const { rows } = await owner.query<{ viewname: string; definition: string }>(
      // By oid, not name: a bare name would be looked up in other schemas too.
      `SELECT relname AS viewname, pg_get_viewdef(oid) AS definition FROM pg_class
       WHERE relnamespace = 'public'::regnamespace AND relkind = 'v'
         AND has_table_privilege('beacon_app', oid, 'SELECT')`,
    );

    expect(rows.map((row) => row.viewname).sort()).toEqual([
      'tenant_metrics',
      'tenant_metrics_1h',
      'tenant_metrics_1m',
    ]);
    for (const view of rows) {
      expect(view.definition, view.viewname).toContain('current_tenant_id()');
    }
  });

  it('keeps the raw metrics, their chunks and the rollups away from the app', async () => {
    const { rows } = await owner.query<{ chunk: string }>(
      "SELECT show_chunks('metrics')::text AS chunk LIMIT 1",
    );
    for (const relation of ['metrics', 'metrics_1m', 'metrics_1h', rows[0]?.chunk ?? '']) {
      await expect(
        asApp(tenantA.tenantId, (client) => client.query(`SELECT 1 FROM ${relation} LIMIT 1`)),
        relation,
      ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
    }
  });

  it("shows the app only the current tenant's rows", async () => {
    await asApp(tenantA.tenantId, async (client) => {
      for (const table of TENANT_TABLES) {
        expect(await tenantIdsIn(client, table), table).toEqual([tenantA.tenantId]);
      }
    });
  });

  it('shows the app no rows when no tenant is set', async () => {
    await asApp(undefined, async (client) => {
      for (const table of TENANT_TABLES) {
        expect(await tenantIdsIn(client, table), table).toEqual([]);
      }
    });
  });

  it('forgets the tenant when the transaction ends', async () => {
    await asApp(tenantA.tenantId, async () => {});

    // Same connection: SET LOCAL left the setting as '' rather than unset.
    await asApp(undefined, async (client) => {
      expect(await tenantIdsIn(client, 'devices')).toEqual([]);
    });
  });

  it("does not let the app write another tenant's rows", async () => {
    await expect(
      asApp(tenantA.tenantId, (client) =>
        client.query(
          `INSERT INTO devices (tenant_id, hostname, os, credential_hash)
           VALUES ($1, 'intruder', 'linux', $2)`,
          [tenantB.tenantId, randomBytes(32).toString('hex')],
        ),
      ),
    ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);

    const changed = await asApp(tenantA.tenantId, async (client) => [
      (await client.query("UPDATE devices SET hostname = 'x' WHERE id = $1", [tenantB.deviceId]))
        .rowCount,
      (await client.query('DELETE FROM alerts WHERE device_id = $1', [tenantB.deviceId])).rowCount,
    ]);
    expect(changed).toEqual([0, 0]);
  });

  it('keeps refresh tokens away from the app role', async () => {
    await expect(
      asApp(tenantA.tenantId, (client) => client.query('SELECT 1 FROM refresh_tokens')),
    ).rejects.toMatchObject(INSUFFICIENT_PRIVILEGE);
  });

  it('shows every tenant to the system role, only after switching to it', async () => {
    const seen = await asApp(undefined, async (client) => {
      await client.query('SET LOCAL ROLE beacon_system');
      return tenantIdsIn(client, 'metrics');
    });
    expect(seen).toEqual(expect.arrayContaining([tenantA.tenantId, tenantB.tenantId]));

    // The switch ends with the transaction.
    const role = await asApp(undefined, (client) => client.query('SELECT current_user AS role'));
    expect(role.rows).toEqual([{ role: 'beacon_app' }]);
  });
});
