import { randomUUID } from 'node:crypto';
import { asc, eq } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseService } from '../src/database/database.service.js';
import { tenantMetrics1h, tenantMetrics1m } from '../src/database/schema.js';
import { testEnv } from './support/env.js';
import { startMigratedPostgres, type TestPostgres } from './support/postgres.js';

describe('metric rollups and retention', () => {
  let postgres: TestPostgres;
  let owner: pg.Pool;
  let database: DatabaseService;

  beforeAll(async () => {
    postgres = await startMigratedPostgres();
    owner = new pg.Pool({ connectionString: postgres.url });
    database = new DatabaseService(testEnv({ DATABASE_URL: postgres.url }));
  });

  afterAll(async () => {
    await database.onApplicationShutdown();
    await owner.end();
    await postgres.stop();
  });

  const createDevice = async () => {
    const tenantId = randomUUID();
    await owner.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [tenantId, 'Acme']);
    const { rows } = await owner.query<{ id: string }>(
      `INSERT INTO devices (tenant_id, hostname, os, credential_hash)
       VALUES ($1, 'host', 'linux', encode(sha256(gen_random_uuid()::text::bytea), 'hex'))
       RETURNING id`,
      [tenantId],
    );
    return { tenantId, deviceId: rows[0]?.id ?? '' };
  };

  type Device = Awaited<ReturnType<typeof createDevice>>;

  const store = (device: Device, at: string, cpu: number, memoryUsed = 4) =>
    owner.query(
      `INSERT INTO metrics (tenant_id, device_id, received_at, cpu_percent, memory_used_bytes,
         memory_total_bytes, disk_used_bytes, disk_total_bytes)
       VALUES ($1, $2, $3, $4, $5, 8, 50, 100)`,
      [device.tenantId, device.deviceId, at, cpu, memoryUsed],
    );

  const minutes = (device: Device) =>
    database.withTenant(device.tenantId, (tx) =>
      tx
        .select()
        .from(tenantMetrics1m)
        .where(eq(tenantMetrics1m.deviceId, device.deviceId))
        .orderBy(asc(tenantMetrics1m.bucket)),
    );

  // Runs outside a transaction, as Timescale requires; the background jobs are paused in tests.
  const refresh = async (view: 'metrics_1m' | 'metrics_1h') => {
    await owner.query(`CALL refresh_continuous_aggregate('${view}', NULL, NULL)`);
  };

  it('rolls raw rows up per minute: average, maximum and sample count', async () => {
    const device = await createDevice();
    await store(device, '2026-06-01T12:00:10Z', 10, 2);
    await store(device, '2026-06-01T12:00:20Z', 30, 4);
    await store(device, '2026-06-01T12:01:10Z', 50, 6);
    await refresh('metrics_1m');

    expect(await minutes(device)).toEqual([
      expect.objectContaining({
        bucket: new Date('2026-06-01T12:00:00Z'),
        cpuAvg: 20,
        cpuMax: 30,
        memoryUsedAvg: 3,
        memoryTotalMax: 8,
        samples: 2,
      }),
      expect.objectContaining({ bucket: new Date('2026-06-01T12:01:00Z'), cpuAvg: 50, samples: 1 }),
    ]);
  });

  it('shows rows that are not materialized yet', async () => {
    const device = await createDevice();
    // Real-time aggregation only covers rows newer than the last refresh (the watermark), which
    // the other tests have moved past 2026-06-01. Live heartbeats always arrive at "now".
    await store(device, new Date().toISOString(), 40);

    expect(await minutes(device)).toEqual([expect.objectContaining({ cpuAvg: 40, samples: 1 })]);
  });

  it('weights each minute by its samples in the hourly rollup', async () => {
    const device = await createDevice();
    // Minute 1: three samples at 10. Minute 2: one sample at 50. A plain mean of the minute
    // averages would say 30; the real mean of the four samples is 20.
    await store(device, '2026-06-01T12:00:10Z', 10);
    await store(device, '2026-06-01T12:00:20Z', 10);
    await store(device, '2026-06-01T12:00:30Z', 10);
    await store(device, '2026-06-01T12:01:10Z', 50);
    await refresh('metrics_1m');
    await refresh('metrics_1h');

    const hours = await database.withTenant(device.tenantId, (tx) =>
      tx.select().from(tenantMetrics1h).where(eq(tenantMetrics1h.deviceId, device.deviceId)),
    );

    expect(hours).toEqual([
      expect.objectContaining({
        bucket: new Date('2026-06-01T12:00:00Z'),
        cpuAvg: 20,
        cpuMax: 50,
        samples: 4,
      }),
    ]);
  });

  it('drops raw rows older than 7 days and keeps newer ones', async () => {
    const device = await createDevice();
    const now = Date.now();
    const daysAgo = (days: number) => new Date(now - days * 86_400_000).toISOString();
    await store(device, daysAgo(10), 1);
    await store(device, daysAgo(1), 2);
    const { rows } = await owner.query<{ job_id: number }>(
      `SELECT job_id FROM timescaledb_information.jobs
       WHERE proc_name = 'policy_retention' AND hypertable_name = 'metrics'`,
    );

    await owner.query('CALL run_job($1)', [rows[0]?.job_id]);

    const left = await owner.query<{ cpu_percent: number }>(
      'SELECT cpu_percent FROM metrics WHERE device_id = $1',
      [device.deviceId],
    );
    expect(left.rows).toEqual([{ cpu_percent: 2 }]);
  });
});
