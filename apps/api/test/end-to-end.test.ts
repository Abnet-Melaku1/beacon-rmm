import { randomUUID } from 'node:crypto';
import type { AlertListResponse, DeviceListResponse, UserRole } from '@beacon/shared';
import type { INestApplicationContext } from '@nestjs/common';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { AccessTokenService } from '../src/auth/access-token.service.js';
import { hashSecret } from '../src/devices/secrets.js';
import type { Clock } from '../src/time/clock.js';
import { createWorker } from '../src/worker-app.js';
import { testEnv } from './support/env.js';
import { startMigratedPostgres, type TestPostgres } from './support/postgres.js';
import { startRedis, type TestRedis } from './support/redis.js';

const PASSWORD_HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';
const GB = 1_000_000_000;
// Short waits, so the test doesn't sit through production timings.
const FAST_INGESTION = { blockMs: 100, claimIdleMs: 200, retryBaseMs: 20, retryMaxMs: 100 };
const FAST_EVALUATION = { diskIntervalMs: 100, offlineIntervalMs: 100 };

/**
 * The Stage 2 promise, through the real API and the real worker: two tenants send heartbeats over
 * HTTP, alerts open, are acknowledged and resolve, and neither tenant ever sees the other's data.
 * The pieces have their own tests; this one proves they fit together.
 */
describe('two tenants, from heartbeat to resolved alert', () => {
  let now = new Date();
  const clock: Clock = { now: () => now };
  let postgres: TestPostgres;
  let redis: TestRedis;
  let pool: pg.Pool;
  let app: NestFastifyApplication;
  let worker: INestApplicationContext;
  const advance = (ms: number) => {
    now = new Date(now.getTime() + ms);
  };

  beforeAll(async () => {
    [postgres, redis] = await Promise.all([startMigratedPostgres(), startRedis()]);
    pool = new pg.Pool({ connectionString: postgres.url });
    const env = testEnv({ DATABASE_URL: postgres.url, REDIS_URL: redis.url, LOG_LEVEL: 'fatal' });
    app = await createApp(env, { clock });
    await app.init();
    worker = await createWorker(env, {
      clock,
      ingestion: { ...FAST_INGESTION, consumerName: 'end-to-end' },
      alertEvaluation: FAST_EVALUATION,
    });
    await vi.waitFor(async () => {
      expect((await app.inject('/health/ready')).statusCode).toBe(200);
    });
  });

  afterAll(async () => {
    await worker.close();
    await app.close();
    await pool.end();
    await Promise.all([postgres.stop(), redis.container.stop()]);
  });

  /** A tenant with one device, an admin and a technician, and rules set through the API. */
  const createTenant = async (offlineThreshold: number) => {
    const tenantId = randomUUID();
    await pool.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [tenantId, 'Acme']);
    const credential = `bcn_device_${randomUUID()}`;
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO devices (tenant_id, hostname, os, credential_hash)
       VALUES ($1, $2, 'linux', $3) RETURNING id`,
      [tenantId, `host-${tenantId.slice(0, 8)}`, hashSecret(credential)],
    );
    const tenant = {
      deviceId: rows[0]?.id ?? '',
      credential,
      admin: await login(tenantId, 'admin'),
      technician: await login(tenantId, 'technician'),
    };
    for (const [kind, threshold] of [
      ['disk_usage', 90],
      ['device_offline', offlineThreshold],
    ] as const) {
      const response = await app.inject({
        method: 'PUT',
        url: `/v1/alert-rules/${kind}`,
        headers: tenant.admin,
        payload: { threshold, enabled: true },
      });
      expect(response.statusCode).toBe(200);
    }
    return tenant;
  };

  type Tenant = Awaited<ReturnType<typeof createTenant>>;

  const login = async (tenantId: string, role: UserRole) => {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO users (tenant_id, email, password_hash, role) VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [tenantId, `${randomUUID()}@example.com`, PASSWORD_HASH, role],
    );
    const { token } = await app
      .get(AccessTokenService)
      .issue({ userId: rows[0]?.id ?? '', tenantId, role });
    return { authorization: `Bearer ${token}` };
  };

  const sendHeartbeat = async (tenant: Tenant, diskUsedPercent: number) => {
    const response = await app.inject({
      method: 'POST',
      url: '/v1/heartbeats',
      headers: { authorization: `Bearer ${tenant.credential}` },
      payload: {
        cpuPercent: 10,
        memory: { usedBytes: 4 * GB, totalBytes: 8 * GB },
        disk: { usedBytes: diskUsedPercent * GB, totalBytes: 100 * GB },
      },
    });
    expect(response.statusCode).toBe(202);
  };

  const alerts = async (tenant: Tenant, state: 'active' | 'resolved' = 'active') =>
    (
      await app.inject({ url: `/v1/alerts?state=${state}`, headers: tenant.technician })
    ).json<AlertListResponse>().alerts;

  const summary = async (tenant: Tenant, state?: 'active' | 'resolved') =>
    (await alerts(tenant, state)).map(({ kind, status, device, observedValue }) => ({
      kind,
      status,
      deviceId: device.id,
      observedValue,
    }));

  it('opens, acknowledges and resolves alerts for each tenant, and only its own', async () => {
    const a = await createTenant(30);
    const b = await createTenant(60);

    // Both disks are over 90%: each tenant gets one alert, for its own device.
    await sendHeartbeat(a, 95);
    await sendHeartbeat(b, 97);
    await vi.waitFor(async () => {
      expect(await summary(a)).toEqual([
        { kind: 'disk_usage', status: 'open', deviceId: a.deviceId, observedValue: 95 },
      ]);
      expect(await summary(b)).toEqual([
        { kind: 'disk_usage', status: 'open', deviceId: b.deviceId, observedValue: 97 },
      ]);
    });

    // Each device list holds only the tenant's own device, with metrics stored by the worker.
    const devices = await app.inject({ url: '/v1/devices', headers: a.technician });
    expect(
      devices.json<DeviceListResponse>().devices.map((device) => ({
        id: device.id,
        diskUsedBytes: device.latestMetrics?.diskUsedBytes,
      })),
    ).toEqual([{ id: a.deviceId, diskUsedBytes: 95 * GB }]);

    // B cannot act on A's alert: to B it does not exist.
    const [alertOfA] = await alerts(a);
    const fromB = await app.inject({
      method: 'POST',
      url: `/v1/alerts/${alertOfA?.id ?? ''}/acknowledge`,
      headers: b.technician,
    });
    expect(fromB.statusCode).toBe(404);
    expect((await alerts(a))[0]?.status).toBe('open');

    const fromA = await app.inject({
      method: 'POST',
      url: `/v1/alerts/${alertOfA?.id ?? ''}/acknowledge`,
      headers: a.technician,
    });
    expect(fromA.statusCode).toBe(200);

    // A's disk is cleaned up: its alert resolves by itself; B's stays open. The next heartbeat
    // comes 10 s later, as from a real agent: one with the same server time would be dropped as a
    // redelivered duplicate.
    advance(10_000);
    await sendHeartbeat(a, 50);
    await vi.waitFor(async () => {
      expect(await summary(a, 'resolved')).toEqual([
        { kind: 'disk_usage', status: 'resolved', deviceId: a.deviceId, observedValue: 95 },
      ]);
    });
    expect(await summary(a)).toEqual([]);
    expect((await summary(b)).map((alert) => alert.status)).toEqual(['open']);

    // 45 s of silence for A, 55 s for B: past A's 30 s offline threshold, not past B's 60 s.
    advance(45_000);
    await vi.waitFor(async () => {
      expect(await summary(a)).toEqual([
        { kind: 'device_offline', status: 'open', deviceId: a.deviceId, observedValue: 45 },
      ]);
    });
    expect((await summary(b)).map((alert) => alert.kind)).toEqual(['disk_usage']);

    // A's device is back: the offline alert resolves.
    await sendHeartbeat(a, 50);
    await vi.waitFor(async () => {
      expect(await summary(a)).toEqual([]);
    });
    expect((await summary(a, 'resolved')).map((alert) => alert.kind).sort()).toEqual([
      'device_offline',
      'disk_usage',
    ]);
  });
});
