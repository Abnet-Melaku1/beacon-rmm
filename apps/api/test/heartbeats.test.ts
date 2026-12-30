import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import pg from 'pg';
import { createClient } from 'redis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { hashSecret } from '../src/devices/secrets.js';
import { HEARTBEAT_STREAM } from '../src/heartbeats/heartbeat-message.js';
import { PresenceService } from '../src/presence/presence.service.js';
import type { Clock } from '../src/time/clock.js';
import { testEnv } from './support/env.js';
import { startMigratedPostgres, type TestPostgres } from './support/postgres.js';
import { startRedis, type TestRedis } from './support/redis.js';

const HEARTBEAT = {
  cpuPercent: 12.5,
  memory: { usedBytes: 4, totalBytes: 8 },
  disk: { usedBytes: 50, totalBytes: 100 },
};

interface TestDevice {
  id: string;
  tenantId: string;
  credential: string;
}

describe('POST /v1/heartbeats', () => {
  let currentTime = new Date('2026-01-01T12:00:00.000Z');
  const clock: Clock = { now: () => currentTime };
  const advanceClock = (ms: number) => {
    currentTime = new Date(currentTime.getTime() + ms);
  };
  let postgres: TestPostgres;
  let redis: TestRedis;
  let pool: pg.Pool;
  let redisClient: ReturnType<typeof createClient>;
  let app: NestFastifyApplication;
  let device: TestDevice;

  beforeAll(async () => {
    [postgres, redis] = await Promise.all([startMigratedPostgres(), startRedis()]);
    pool = new pg.Pool({ connectionString: postgres.url });
    redisClient = createClient({ url: redis.url });
    await redisClient.connect();
    app = await createApp(testEnv({ DATABASE_URL: postgres.url, REDIS_URL: redis.url }), { clock });
    await app.init();
    // Redis connects in the background.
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

  beforeEach(async () => {
    await redisClient.del(HEARTBEAT_STREAM);
    device = await createDevice();
  });

  async function createDevice(): Promise<TestDevice> {
    const created = {
      id: randomUUID(),
      tenantId: randomUUID(),
      credential: `bcn_device_${randomUUID()}`,
    };
    await pool.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [created.tenantId, 'Acme']);
    await pool.query(
      `INSERT INTO devices (id, tenant_id, hostname, os, credential_hash)
       VALUES ($1, $2, 'web-01', 'linux', $3)`,
      [created.id, created.tenantId, hashSecret(created.credential)],
    );
    return created;
  }

  const send = (credential: string | undefined, payload: object = HEARTBEAT) =>
    app.inject({
      method: 'POST',
      url: '/v1/heartbeats',
      headers: credential === undefined ? {} : { authorization: `Bearer ${credential}` },
      payload,
    });

  const presenceOf = async ({ tenantId, id }: TestDevice) =>
    (await app.get(PresenceService).getPresence(tenantId, [id])).get(id);

  const queuedMessages = async (): Promise<unknown[]> => {
    const entries = await redisClient.xRange(HEARTBEAT_STREAM, '-', '+');
    return (entries ?? []).map(({ message }) => JSON.parse(message['data'] ?? '') as unknown);
  };

  it('queues the heartbeat with the identity and time set by the server', async () => {
    const response = await send(device.credential, {
      ...HEARTBEAT,
      // A compromised agent must not be able to write into another tenant or change history.
      tenantId: randomUUID(),
      deviceId: randomUUID(),
      receivedAt: '2000-01-01T00:00:00.000Z',
    });

    expect(response.statusCode).toBe(202);
    expect(response.body).toBe('');
    const messages = await queuedMessages();
    expect(messages).toEqual([
      {
        ...HEARTBEAT,
        tenantId: device.tenantId,
        deviceId: device.id,
        receivedAt: clock.now().toISOString(),
      },
    ]);
  });

  it.each([
    ['no credential', undefined],
    ['an unknown credential', 'bcn_device_unknown'],
    ['an enrollment token', 'bcn_enroll_unknown'],
  ])('refuses %s before looking at the body', async (_case, credential) => {
    const response = await send(credential, { invalid: true });

    expect(response.statusCode).toBe(401);
    expect(await queuedMessages()).toEqual([]);
  });

  it.each([
    ['CPU above 100%', 'cpuPercent', { ...HEARTBEAT, cpuPercent: 100.1 }],
    [
      'more used than total',
      'disk.usedBytes',
      { ...HEARTBEAT, disk: { usedBytes: 2, totalBytes: 1 } },
    ],
    [
      'part of a byte',
      'memory.usedBytes',
      { ...HEARTBEAT, memory: { usedBytes: 0.5, totalBytes: 1 } },
    ],
  ])('rejects %s', async (_case, path, payload) => {
    const response = await send(device.credential, payload);

    expect(response.statusCode).toBe(422);
    expect(response.json()).toMatchObject({ errors: [{ path }] });
    expect(await queuedMessages()).toEqual([]);
  });

  it('answers 503 while Redis is out of memory, then recovers', async () => {
    await redisClient.configSet('maxmemory', '1');
    const refused = await send(device.credential);
    await redisClient.configSet('maxmemory', '0');

    expect(refused.statusCode).toBe(503);
    expect(refused.json()).toMatchObject({ detail: 'Heartbeats cannot be accepted right now' });
    expect((await send(device.credential)).statusCode).toBe(202);
    expect(await queuedMessages()).toHaveLength(1);
  });

  it('does not mark a device as seen when Redis is too full to queue its heartbeat', async () => {
    await redisClient.configSet('maxmemory', '1');
    await send(device.credential);
    await redisClient.configSet('maxmemory', '0');

    expect(await presenceOf(device)).toEqual({ isOnline: false, lastSeenAt: null });
  });

  describe('presence', () => {
    it('shows a device as online until 30 s after its last heartbeat', async () => {
      const sentAt = clock.now();
      await send(device.credential);

      advanceClock(30_000);
      expect(await presenceOf(device)).toEqual({ isOnline: true, lastSeenAt: sentAt });
      advanceClock(1);
      expect(await presenceOf(device)).toEqual({ isOnline: false, lastSeenAt: sentAt });
    });

    it("never reports another tenant's device as seen", async () => {
      await send(device.credential);
      const otherTenant = await createDevice();

      const presence = await app
        .get(PresenceService)
        .getPresence(otherTenant.tenantId, [device.id]);

      expect(presence.get(device.id)).toEqual({ isOnline: false, lastSeenAt: null });
    });
  });

  it('limits each device separately, even behind one address', async () => {
    const statusCodes: number[] = [];
    for (let request = 1; request <= 61; request++) {
      statusCodes.push((await send(device.credential)).statusCode);
    }

    expect(new Set(statusCodes.slice(0, 60))).toEqual(new Set([202]));
    expect(statusCodes[60]).toBe(429);
    const neighbor = await createDevice();
    expect((await send(neighbor.credential)).statusCode).toBe(202);
  });
});
