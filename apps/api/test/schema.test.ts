import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// https://www.postgresql.org/docs/18/errcodes-appendix.html
const FOREIGN_KEY_VIOLATION = { code: '23503' };
const CHECK_VIOLATION = { code: '23514' };

describe('database schema', () => {
  let container: StartedTestContainer;
  let pool: pg.Pool;

  beforeAll(async () => {
    container = await new GenericContainer('timescale/timescaledb:2.32.3-pg18')
      .withEnvironment({ POSTGRES_PASSWORD: 'test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start();
    pool = new pg.Pool({
      host: container.getHost(),
      port: container.getMappedPort(5432),
      user: 'postgres',
      password: 'test',
      database: 'postgres',
    });
    // The same files production runs, so a broken migration fails here first.
    await migrate(drizzle(pool), { migrationsFolder: 'migrations' });
  });

  afterAll(async () => {
    await pool.end();
    await container.stop();
  });

  async function insertReturningId(query: string, values: unknown[]): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(`${query} RETURNING id`, values);
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('insert returned no id');
    return id;
  }

  const createTenant = () => insertReturningId('INSERT INTO tenants (name) VALUES ($1)', ['Acme']);

  const createDevice = (tenantId: string, os = 'linux', hostname = 'web-01') =>
    insertReturningId('INSERT INTO devices (tenant_id, hostname, os) VALUES ($1, $2, $3)', [
      tenantId,
      hostname,
      os,
    ]);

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

    await expect(createDevice(tenantId, 'beos')).rejects.toMatchObject(CHECK_VIOLATION);
    await expect(createDevice(tenantId, 'linux', '')).rejects.toMatchObject(CHECK_VIOLATION);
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
});
