import { randomUUID } from 'node:crypto';
import { type DeviceListResponse, deviceListSchema, type UserRole } from '@beacon/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import pg from 'pg';
import { createClient } from 'redis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { AccessTokenService } from '../src/auth/access-token.service.js';
import { DEVICE_LIST_LIMIT } from '../src/devices/devices.controller.js';
import { presenceKey } from '../src/presence/presence.js';
import type { Clock } from '../src/time/clock.js';
import { testEnv } from './support/env.js';
import { startMigratedPostgres, type TestPostgres } from './support/postgres.js';
import { startRedis, type TestRedis } from './support/redis.js';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const secondsAgo = (seconds: number) => new Date(NOW.getTime() - seconds * 1000);

describe('GET /v1/devices', () => {
  const clock: Clock = { now: () => NOW };
  let postgres: TestPostgres;
  let redis: TestRedis;
  let pool: pg.Pool;
  let redisClient: ReturnType<typeof createClient>;
  let app: NestFastifyApplication;
  let tokens: AccessTokenService;

  beforeAll(async () => {
    [postgres, redis] = await Promise.all([startMigratedPostgres(), startRedis()]);
    pool = new pg.Pool({ connectionString: postgres.url });
    redisClient = createClient({ url: redis.url });
    // The last test stops Redis on purpose; without a listener that would crash the run.
    redisClient.on('error', () => undefined);
    await redisClient.connect();
    app = await createApp(testEnv({ DATABASE_URL: postgres.url, REDIS_URL: redis.url }), { clock });
    app.useLogger(false);
    await app.init();
    tokens = app.get(AccessTokenService);
    await vi.waitFor(async () => {
      expect((await app.inject('/health/ready')).statusCode).toBe(200);
    });
  });

  afterAll(async () => {
    await app.close();
    redisClient.destroy();
    await pool.end();
    await Promise.all([postgres.stop(), redis.container.stop()]);
  });

  const createTenant = async (): Promise<string> => {
    const id = randomUUID();
    await pool.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [id, 'Acme']);
    return id;
  };

  const createDevice = async (tenantId: string, hostname: string): Promise<string> => {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO devices (tenant_id, hostname, os, credential_hash)
       VALUES ($1, $2, 'linux', encode(sha256(gen_random_uuid()::text::bytea), 'hex')) RETURNING id`,
      [tenantId, hostname],
    );
    return rows[0]?.id ?? '';
  };

  const storeMetrics = (tenantId: string, deviceId: string, receivedAt: Date, cpu: number) =>
    pool.query(
      `INSERT INTO metrics (tenant_id, device_id, received_at, cpu_percent, memory_used_bytes,
         memory_total_bytes, disk_used_bytes, disk_total_bytes)
       VALUES ($1, $2, $3, $4, 4, 8, 50, 100)`,
      [tenantId, deviceId, receivedAt, cpu],
    );

  const markSeen = (tenantId: string, deviceId: string, at: Date) =>
    redisClient.zAdd(presenceKey(tenantId), { score: at.getTime(), value: deviceId });

  const list = async (tenantId: string, role: UserRole = 'viewer') => {
    const { token } = await tokens.issue({ userId: randomUUID(), tenantId, role });
    return app.inject({
      method: 'GET',
      url: '/v1/devices',
      headers: { authorization: `Bearer ${token}` },
    });
  };

  it('lists the tenant devices with status and newest metrics', async () => {
    const tenantId = await createTenant();
    const online = await createDevice(tenantId, 'b-online');
    const offline = await createDevice(tenantId, 'a-offline');
    const silent = await createDevice(tenantId, 'c-never-seen');
    await storeMetrics(tenantId, online, secondsAgo(20), 10);
    await storeMetrics(tenantId, online, secondsAgo(10), 55.5);
    await storeMetrics(tenantId, offline, secondsAgo(600), 90);
    await markSeen(tenantId, online, secondsAgo(10));
    await markSeen(tenantId, offline, secondsAgo(600));

    const response = await list(tenantId);

    expect(response.statusCode).toBe(200);
    const body = response.json<DeviceListResponse>();
    // The dashboard parses with the shared schema; the API's output has to pass it.
    expect(deviceListSchema.safeParse(body).success).toBe(true);
    expect(body.truncated).toBe(false);
    // The online device, seen 10 s ago, turns offline 30 s after that unless it sends again.
    expect(body.statusChangesInMs).toBe(20_001);
    expect(body.devices.map((device) => device.hostname)).toEqual([
      'a-offline',
      'b-online',
      'c-never-seen',
    ]);
    expect(body.devices[1]).toMatchObject({
      id: online,
      isOnline: true,
      lastSeenAt: secondsAgo(10).toISOString(),
      latestMetrics: {
        receivedAt: secondsAgo(10).toISOString(),
        cpuPercent: 55.5,
        memoryUsedBytes: 4,
        memoryTotalBytes: 8,
        diskUsedBytes: 50,
        diskTotalBytes: 100,
      },
    });
    expect(body.devices[0]).toMatchObject({ id: offline, isOnline: false });
    expect(body.devices[2]).toMatchObject({
      id: silent,
      isOnline: false,
      lastSeenAt: null,
      latestMetrics: null,
    });
  });

  it("never shows another tenant's devices", async () => {
    const mine = await createTenant();
    const theirs = await createTenant();
    await createDevice(mine, 'mine');
    await createDevice(theirs, 'theirs');

    const body = (await list(mine)).json<DeviceListResponse>();

    expect(body.devices.map((device) => device.hostname)).toEqual(['mine']);
    // Nothing online: nothing will turn offline.
    expect(body.statusChangesInMs).toBeNull();
  });

  it('answers 401 without a token', async () => {
    expect((await app.inject({ method: 'GET', url: '/v1/devices' })).statusCode).toBe(401);
  });

  it(`returns at most ${String(DEVICE_LIST_LIMIT)} devices and says when there are more`, async () => {
    const tenantId = await createTenant();
    await pool.query(
      `INSERT INTO devices (tenant_id, hostname, os, credential_hash)
       SELECT $1, 'host-' || n, 'linux', encode(sha256(n::text::bytea), 'hex')
       FROM generate_series(1, $2::int) AS n`,
      [tenantId, DEVICE_LIST_LIMIT + 1],
    );

    const body = (await list(tenantId)).json<DeviceListResponse>();

    expect(body.devices).toHaveLength(DEVICE_LIST_LIMIT);
    expect(body.truncated).toBe(true);
  });

  // Last: it stops Redis.
  it('answers 503 rather than calling every device offline when Redis is down', async () => {
    const tenantId = await createTenant();
    await createDevice(tenantId, 'web-01');
    await redis.container.stop();

    const response = await list(tenantId);

    expect(response.statusCode).toBe(503);
  });
});
