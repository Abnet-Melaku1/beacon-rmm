import { randomBytes } from 'node:crypto';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { startMigratedPostgres, type TestPostgres } from './support/postgres.js';

// https://www.postgresql.org/docs/18/errcodes-appendix.html
const FOREIGN_KEY_VIOLATION = { code: '23503' };
const CHECK_VIOLATION = { code: '23514' };

describe('database schema', () => {
  let postgres: TestPostgres;
  let pool: pg.Pool;

  beforeAll(async () => {
    postgres = await startMigratedPostgres();
    pool = new pg.Pool({ connectionString: postgres.url });
  });

  afterAll(async () => {
    await pool.end();
    await postgres.stop();
  });

  async function insertReturningId(query: string, values: unknown[]): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(`${query} RETURNING id`, values);
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('insert returned no id');
    return id;
  }

  const createTenant = () => insertReturningId('INSERT INTO tenants (name) VALUES ($1)', ['Acme']);

  const createDevice = (
    tenantId: string,
    { os = 'linux', hostname = 'web-01', credentialHash = randomBytes(32).toString('hex') } = {},
  ) =>
    insertReturningId(
      'INSERT INTO devices (tenant_id, hostname, os, credential_hash) VALUES ($1, $2, $3, $4)',
      [tenantId, hostname, os, credentialHash],
    );

  it('generates UUIDv7 ids', async () => {
    expect(await createTenant()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
  });

  it('rejects a device whose tenant does not exist', async () => {
    await expect(createDevice('01890000-0000-7000-8000-000000000000')).rejects.toMatchObject(
      FOREIGN_KEY_VIOLATION,
    );
  });

  it('rejects an unsupported operating system and an empty hostname', async () => {
    const tenantId = await createTenant();

    await expect(createDevice(tenantId, { os: 'beos' })).rejects.toMatchObject(CHECK_VIOLATION);
    await expect(createDevice(tenantId, { hostname: '' })).rejects.toMatchObject(CHECK_VIOLATION);
  });

  it('rejects a credential that was not hashed', async () => {
    const tenantId = await createTenant();

    await expect(
      createDevice(tenantId, { credentialHash: 'bcn_dev_plaintext' }),
    ).rejects.toMatchObject(CHECK_VIOLATION);
  });

  describe('metrics', () => {
    const RECEIVED_AT = '2026-01-01T00:00:00Z';

    const insertMetric = (
      tenantId: string,
      deviceId: string,
      { cpu = 12.5, memoryUsed = 4, onConflict = '' } = {},
    ) =>
      pool.query(
        `INSERT INTO metrics (tenant_id, device_id, received_at, cpu_percent, memory_used_bytes,
           memory_total_bytes, disk_used_bytes, disk_total_bytes)
         VALUES ($1, $2, $3, $4, $5, 8, 50, 100) ${onConflict}`,
        [tenantId, deviceId, RECEIVED_AT, cpu, memoryUsed],
      );

    it('is split into one chunk per day', async () => {
      const { rows } = await pool.query(
        `SELECT column_name, time_interval = INTERVAL '1 day' AS is_daily
         FROM timescaledb_information.dimensions WHERE hypertable_name = 'metrics'`,
      );

      expect(rows).toEqual([{ column_name: 'received_at', is_daily: true }]);
    });

    it('stores a redelivered heartbeat only once', async () => {
      const tenantId = await createTenant();
      const deviceId = await createDevice(tenantId);
      const onConflict = 'ON CONFLICT DO NOTHING';

      expect((await insertMetric(tenantId, deviceId, { onConflict })).rowCount).toBe(1);
      expect((await insertMetric(tenantId, deviceId, { onConflict })).rowCount).toBe(0);
    });

    it("rejects a metric that pairs one tenant with another tenant's device", async () => {
      const deviceId = await createDevice(await createTenant());
      const otherTenantId = await createTenant();

      await expect(insertMetric(otherTenantId, deviceId)).rejects.toMatchObject(
        FOREIGN_KEY_VIOLATION,
      );
    });

    it.each([
      ['CPU above 100%', { cpu: 100.5 }],
      ['a CPU value that is not a number', { cpu: Number.NaN }],
      ['more memory used than installed', { memoryUsed: 9 }],
    ])('rejects %s', async (_case, values) => {
      const tenantId = await createTenant();
      const deviceId = await createDevice(tenantId);

      await expect(insertMetric(tenantId, deviceId, values)).rejects.toMatchObject(CHECK_VIOLATION);
    });
  });

  describe('users', () => {
    const PASSWORD_HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';

    const createUser = async (overrides: { email?: string; role?: string; hash?: string } = {}) =>
      insertReturningId(
        'INSERT INTO users (tenant_id, email, password_hash, role) VALUES ($1, $2, $3, $4)',
        [
          await createTenant(),
          overrides.email ?? `${randomBytes(4).toString('hex')}@example.com`,
          overrides.hash ?? PASSWORD_HASH,
          overrides.role ?? 'viewer',
        ],
      );

    it('allows an email only once, across all tenants', async () => {
      await createUser({ email: 'ada@example.com' });

      await expect(createUser({ email: 'ada@example.com' })).rejects.toMatchObject({
        code: '23505',
      });
    });

    it.each([
      ['an email with capitals', { email: 'Ada@Example.com' }],
      ['an unknown role', { role: 'superuser' }],
      ['a password that is not an argon2id hash', { hash: 'hunter2' }],
    ])('rejects %s', async (_case, overrides) => {
      await expect(createUser(overrides)).rejects.toMatchObject(CHECK_VIOLATION);
    });
  });

  describe('alerts', () => {
    const UNIQUE_VIOLATION = { code: '23505' };

    const createRule = (tenantId: string, kind = 'disk_usage', threshold = 90) =>
      insertReturningId(
        'INSERT INTO alert_rules (tenant_id, kind, threshold) VALUES ($1, $2, $3)',
        [tenantId, kind, threshold],
      );

    const openAlert = (tenantId: string, ruleId: string, deviceId: string, status = 'open') =>
      insertReturningId(
        `INSERT INTO alerts (tenant_id, rule_id, device_id, status, observed_value, opened_at,
           resolved_at)
         VALUES ($1, $2, $3, $4, 95, now(), CASE WHEN $4 = 'resolved' THEN now() END)`,
        [tenantId, ruleId, deviceId, status],
      );

    it.each([
      ['an offline threshold below 30 s', 'device_offline', 29],
      ['a disk threshold of 100%', 'disk_usage', 100],
      ['an unknown kind', 'cpu_usage', 50],
    ])('rejects %s', async (_case, kind, threshold) => {
      await expect(createRule(await createTenant(), kind, threshold)).rejects.toMatchObject(
        CHECK_VIOLATION,
      );
    });

    it('allows one rule of each kind per tenant', async () => {
      const tenantId = await createTenant();
      await createRule(tenantId, 'disk_usage');
      await createRule(tenantId, 'device_offline', 60);

      await expect(createRule(tenantId, 'disk_usage')).rejects.toMatchObject(UNIQUE_VIOLATION);
    });

    it('allows one active alert per rule and device, and a new one after resolving', async () => {
      const tenantId = await createTenant();
      const ruleId = await createRule(tenantId);
      const deviceId = await createDevice(tenantId);
      await openAlert(tenantId, ruleId, deviceId, 'resolved');
      await openAlert(tenantId, ruleId, deviceId, 'open');

      await expect(openAlert(tenantId, ruleId, deviceId, 'open')).rejects.toMatchObject(
        UNIQUE_VIOLATION,
      );
    });

    it("rejects an alert that uses another tenant's rule", async () => {
      const ruleId = await createRule(await createTenant());
      const tenantId = await createTenant();

      await expect(openAlert(tenantId, ruleId, await createDevice(tenantId))).rejects.toMatchObject(
        FOREIGN_KEY_VIOLATION,
      );
    });

    it('rejects a resolved alert without a resolve time', async () => {
      const tenantId = await createTenant();
      const ruleId = await createRule(tenantId);
      const deviceId = await createDevice(tenantId);

      await expect(
        pool.query(
          `INSERT INTO alerts (tenant_id, rule_id, device_id, status, observed_value, opened_at)
           VALUES ($1, $2, $3, 'resolved', 95, now())`,
          [tenantId, ruleId, deviceId],
        ),
      ).rejects.toMatchObject(CHECK_VIOLATION);
    });

    describe('lifecycle columns', () => {
      const insertAlert = async (
        columns: { status: string; acknowledgedAt?: boolean; byTenantUser?: boolean },
        actorTenantId?: string,
      ) => {
        const tenantId = await createTenant();
        const ruleId = await createRule(tenantId);
        const deviceId = await createDevice(tenantId);
        const actor = await insertReturningId(
          `INSERT INTO users (tenant_id, email, password_hash, role)
           VALUES ($1, $2, '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA', 'technician')`,
          [actorTenantId ?? tenantId, `${randomBytes(4).toString('hex')}@example.com`],
        );
        const acknowledged = columns.acknowledgedAt ?? false;
        return pool.query(
          `INSERT INTO alerts (tenant_id, rule_id, device_id, status, observed_value, opened_at,
             acknowledged_at, acknowledged_by, resolved_at, resolved_by)
           VALUES ($1, $2, $3, $4, 95, now(),
             CASE WHEN $5 THEN now() END, CASE WHEN $5 THEN $6::uuid END,
             CASE WHEN $4 = 'resolved' THEN now() END, CASE WHEN $7 THEN $6::uuid END)`,
          [
            tenantId,
            ruleId,
            deviceId,
            columns.status,
            acknowledged,
            actor,
            columns.byTenantUser ?? false,
          ],
        );
      };

      it.each([
        ['an acknowledged alert without an acknowledge time', { status: 'acknowledged' }],
        ['an open alert with an acknowledge time', { status: 'open', acknowledgedAt: true }],
        ['a resolver on an alert that is not resolved', { status: 'open', byTenantUser: true }],
      ])('rejects %s', async (_case, columns) => {
        await expect(insertAlert(columns)).rejects.toMatchObject(CHECK_VIOLATION);
      });

      it('accepts an alert resolved after being acknowledged, by a user of its tenant', async () => {
        const result = await insertAlert({
          status: 'resolved',
          acknowledgedAt: true,
          byTenantUser: true,
        });

        expect(result.rowCount).toBe(1);
      });

      it('rejects an acknowledgement by a user of another tenant', async () => {
        await expect(
          insertAlert({ status: 'acknowledged', acknowledgedAt: true }, await createTenant()),
        ).rejects.toMatchObject(FOREIGN_KEY_VIOLATION);
      });
    });
  });
});
