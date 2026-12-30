import { randomUUID } from 'node:crypto';
import { metricHistorySchema, type MetricHistoryResponse } from '@beacon/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { AccessTokenService } from '../src/auth/access-token.service.js';
import type { Clock } from '../src/time/clock.js';
import { testEnv } from './support/env.js';
import { startMigratedPostgres, type TestPostgres } from './support/postgres.js';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);

describe('GET /v1/devices/:id/metrics', () => {
  const clock: Clock = { now: () => NOW };
  let postgres: TestPostgres;
  let pool: pg.Pool;
  let app: NestFastifyApplication;
  let tokens: AccessTokenService;

  beforeAll(async () => {
    postgres = await startMigratedPostgres();
    pool = new pg.Pool({ connectionString: postgres.url });
    app = await createApp(testEnv({ DATABASE_URL: postgres.url }), { clock });
    await app.init();
    tokens = app.get(AccessTokenService);
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
    await postgres.stop();
  });

  const createDevice = async (tenantId = randomUUID()) => {
    await pool.query('INSERT INTO tenants (id, name) VALUES ($1, $2) ON CONFLICT DO NOTHING', [
      tenantId,
      'Acme',
    ]);
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO devices (tenant_id, hostname, os, credential_hash)
       VALUES ($1, 'host', 'linux', encode(sha256(gen_random_uuid()::text::bytea), 'hex'))
       RETURNING id`,
      [tenantId],
    );
    return { tenantId, deviceId: rows[0]?.id ?? '' };
  };

  type Device = Awaited<ReturnType<typeof createDevice>>;

  // Every rollup in these tests is real-time: no refresh has run, so nothing is materialized yet.
  const store = (device: Device, at: Date, cpu: number, { diskTotal = 100 } = {}) =>
    pool.query(
      `INSERT INTO metrics (tenant_id, device_id, received_at, cpu_percent, memory_used_bytes,
         memory_total_bytes, disk_used_bytes, disk_total_bytes)
       VALUES ($1, $2, $3, $4, 2, 8, $5, $6)`,
      [device.tenantId, device.deviceId, at, cpu, diskTotal === 0 ? 0 : 25, diskTotal],
    );

  const history = async (device: Device, query = '', tenantId = device.tenantId) => {
    const { token } = await tokens.issue({ userId: randomUUID(), tenantId, role: 'viewer' });
    return app.inject({
      method: 'GET',
      url: `/v1/devices/${device.deviceId}/metrics${query}`,
      headers: { authorization: `Bearer ${token}` },
    });
  };

  it('returns one point per minute of the last hour by default', async () => {
    const device = await createDevice();
    await store(device, minutesAgo(90), 99);
    await store(device, new Date(minutesAgo(10).getTime() + 10_000), 10);
    await store(device, new Date(minutesAgo(10).getTime() + 20_000), 30);
    await store(device, new Date(minutesAgo(5).getTime() + 10_000), 50);

    const response = await history(device);

    expect(response.statusCode).toBe(200);
    const body = response.json<MetricHistoryResponse>();
    expect(metricHistorySchema.safeParse(body).success).toBe(true);
    expect(body).toEqual({
      range: '1h',
      resolution: '1m',
      points: [
        {
          at: minutesAgo(10).toISOString(),
          cpuAvg: 20,
          cpuMax: 30,
          memoryPercent: 25,
          diskPercent: 25,
        },
        {
          at: minutesAgo(5).toISOString(),
          cpuAvg: 50,
          cpuMax: 50,
          memoryPercent: 25,
          diskPercent: 25,
        },
      ],
    });
  });

  it('reads hourly buckets for a week', async () => {
    const device = await createDevice();
    await store(device, minutesAgo(3 * 24 * 60), 10);
    await store(device, minutesAgo(3 * 24 * 60 - 1), 30);
    await store(device, minutesAgo(30), 50);

    const body = (await history(device, '?range=7d')).json<MetricHistoryResponse>();

    expect(body.resolution).toBe('1h');
    expect(body.points.map(({ at, cpuAvg }) => ({ at, cpuAvg }))).toEqual([
      { at: minutesAgo(3 * 24 * 60).toISOString(), cpuAvg: 20 },
      { at: minutesAgo(60).toISOString(), cpuAvg: 50 },
    ]);
  });

  it('reports an unknown disk size as null instead of dividing by zero', async () => {
    const device = await createDevice();
    await store(device, minutesAgo(1), 10, { diskTotal: 0 });

    const body = (await history(device)).json<MetricHistoryResponse>();

    expect(body.points).toEqual([expect.objectContaining({ diskPercent: null })]);
  });

  it('returns no points for a device without data, and 404 for an unknown device', async () => {
    const device = await createDevice();

    expect((await history(device)).json<MetricHistoryResponse>().points).toEqual([]);
    expect((await history({ tenantId: device.tenantId, deviceId: randomUUID() })).statusCode).toBe(
      404,
    );
  });

  it("answers 404 for another tenant's device", async () => {
    const theirs = await createDevice();
    await store(theirs, minutesAgo(1), 10);
    const { tenantId: mine } = await createDevice();

    expect((await history(theirs, '', mine)).statusCode).toBe(404);
  });

  it('rejects a malformed id or an unknown range with 422', async () => {
    const device = await createDevice();

    expect((await history(device, '?range=1y')).statusCode).toBe(422);
    expect((await history({ ...device, deviceId: 'nope' })).statusCode).toBe(422);
  });
});
