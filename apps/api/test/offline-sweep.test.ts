import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import pg from 'pg';
import { createClient } from 'redis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AlertEvaluationRepository } from '../src/alerts/evaluation/alert-evaluation.repository.js';
import { OfflineSweep } from '../src/alerts/evaluation/offline-sweep.js';
import { DatabaseService } from '../src/database/database.service.js';
import { TenantEventPublisher, tenantEventsChannel } from '../src/events/tenant-events.js';
import { presenceKey } from '../src/presence/presence.js';
import { RedisService } from '../src/redis/redis.service.js';
import type { Clock } from '../src/time/clock.js';
import { testEnv } from './support/env.js';
import { startMigratedPostgres, type TestPostgres } from './support/postgres.js';
import { startRedis, type TestRedis } from './support/redis.js';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const secondsAgo = (seconds: number) => NOW.getTime() - seconds * 1000;
const OPTIONS = {
  diskIntervalMs: 3_600_000,
  maxMetricAgeMs: 300_000,
  offlineIntervalMs: 3_600_000,
};

describe('OfflineSweep', () => {
  const clock: Clock = { now: () => NOW };
  let postgres: TestPostgres;
  let redis: TestRedis;
  let pool: pg.Pool;
  let redisClient: ReturnType<typeof createClient>;
  let database: DatabaseService;
  let redisService: RedisService;
  let sweep: OfflineSweep;

  beforeAll(async () => {
    Logger.overrideLogger(false);
    [postgres, redis] = await Promise.all([startMigratedPostgres(), startRedis()]);
    pool = new pg.Pool({ connectionString: postgres.url });
    redisClient = createClient({ url: redis.url });
    await redisClient.connect();
    const env = testEnv({ DATABASE_URL: postgres.url, REDIS_URL: redis.url });
    database = new DatabaseService(env);
    redisService = new RedisService(env);
    redisService.onModuleInit();
    await vi.waitFor(() => redisService.ping());
    // Not started: each test calls sweep() itself.
    sweep = new OfflineSweep(
      new AlertEvaluationRepository(database),
      redisService,
      new TenantEventPublisher(redisService),
      clock,
      OPTIONS,
    );
  });

  afterAll(async () => {
    redisService.onApplicationShutdown();
    redisClient.destroy();
    await database.onApplicationShutdown();
    await pool.end();
    await Promise.all([postgres.stop(), redis.container.stop()]);
  });

  const createTenant = async (
    offlineRule?: { threshold: number; enabled?: boolean },
    tenantId: string = randomUUID(),
  ) => {
    await pool.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [tenantId, 'Acme']);
    if (offlineRule !== undefined) {
      await pool.query(
        `INSERT INTO alert_rules (tenant_id, kind, threshold, enabled)
         VALUES ($1, 'device_offline', $2, $3)`,
        [tenantId, offlineRule.threshold, offlineRule.enabled ?? true],
      );
    }
    return tenantId;
  };

  /** A device last seen `lastSeenSecondsAgo` seconds ago, or never when undefined. */
  const createDevice = async (tenantId: string, lastSeenSecondsAgo?: number) => {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO devices (tenant_id, hostname, os, credential_hash)
       VALUES ($1, 'host', 'linux', encode(sha256(gen_random_uuid()::text::bytea), 'hex'))
       RETURNING id`,
      [tenantId],
    );
    const deviceId = rows[0]?.id ?? '';
    if (lastSeenSecondsAgo !== undefined) {
      await markSeen(tenantId, deviceId, lastSeenSecondsAgo);
    }
    return deviceId;
  };

  const markSeen = (tenantId: string, member: string, seconds: number) =>
    redisClient.zAdd(presenceKey(tenantId), { score: secondsAgo(seconds), value: member });

  /** Runs once and returns what changed for this tenant; other tests' tenants are left out. */
  const evaluateFor = async (tenantId: string) => {
    const { opened, resolved } = await sweep.sweep();
    return {
      opened: opened.filter((alert) => alert.tenantId === tenantId),
      resolved: resolved.filter((alert) => alert.tenantId === tenantId),
    };
  };

  const openedFor = async (tenantId: string) => (await evaluateFor(tenantId)).opened;

  it('opens an alert for a device silent for longer than the threshold, and only then', async () => {
    const tenantId = await createTenant({ threshold: 60 });
    const silent = await createDevice(tenantId, 90);
    await createDevice(tenantId, 60);
    await createDevice(tenantId, 5);

    expect(await openedFor(tenantId)).toEqual([
      { id: expect.any(String) as string, tenantId, deviceId: silent, observedValue: 90 },
    ]);
  });

  it('does not open a second alert while one is active', async () => {
    const tenantId = await createTenant({ threshold: 30 });
    await createDevice(tenantId, 120);
    expect(await openedFor(tenantId)).toHaveLength(1);

    expect(await openedFor(tenantId)).toEqual([]);
  });

  it('ignores disabled rules and tenants without an offline rule', async () => {
    const disabled = await createTenant({ threshold: 30, enabled: false });
    const withoutRule = await createTenant();
    await createDevice(disabled, 120);
    await createDevice(withoutRule, 120);

    const { opened } = await sweep.sweep();

    expect(opened.filter((alert) => [disabled, withoutRule].includes(alert.tenantId))).toEqual([]);
  });

  it('does not alert for a device that has never been seen', async () => {
    const tenantId = await createTenant({ threshold: 30 });
    await createDevice(tenantId);

    expect(await openedFor(tenantId)).toEqual([]);
  });

  it("skips members that are not one of the tenant's devices", async () => {
    const tenantId = await createTenant({ threshold: 30 });
    const real = await createDevice(tenantId, 120);
    const otherTenantsDevice = await createDevice(await createTenant(), 120);
    await markSeen(tenantId, otherTenantsDevice, 120);
    await markSeen(tenantId, 'not-a-uuid', 120);

    const opened = await openedFor(tenantId);

    expect(opened.map((alert) => alert.deviceId)).toEqual([real]);
  });

  describe('resolving', () => {
    const statusOf = async (deviceId: string) =>
      (
        await pool.query<{ status: string }>('SELECT status FROM alerts WHERE device_id = $1', [
          deviceId,
        ])
      ).rows;

    it('resolves the alert once the device is seen again, and does not reopen it', async () => {
      const tenantId = await createTenant({ threshold: 30 });
      const deviceId = await createDevice(tenantId, 120);
      expect(await openedFor(tenantId)).toHaveLength(1);

      await markSeen(tenantId, deviceId, 2);
      const { opened, resolved } = await evaluateFor(tenantId);

      expect(resolved.map((alert) => alert.deviceId)).toEqual([deviceId]);
      expect(opened).toEqual([]);
      expect(await statusOf(deviceId)).toEqual([{ status: 'resolved' }]);
    });

    it('keeps the alert open while the device stays silent', async () => {
      const tenantId = await createTenant({ threshold: 30 });
      const deviceId = await createDevice(tenantId, 120);
      expect(await openedFor(tenantId)).toHaveLength(1);

      expect((await evaluateFor(tenantId)).resolved).toEqual([]);
      expect(await statusOf(deviceId)).toEqual([{ status: 'open' }]);
    });

    it('resolves the alerts of a rule that was disabled', async () => {
      const tenantId = await createTenant({ threshold: 30 });
      const deviceId = await createDevice(tenantId, 120);
      expect(await openedFor(tenantId)).toHaveLength(1);

      await pool.query('UPDATE alert_rules SET enabled = false WHERE tenant_id = $1', [tenantId]);

      expect((await evaluateFor(tenantId)).resolved).toHaveLength(1);
      expect(await statusOf(deviceId)).toEqual([{ status: 'resolved' }]);
    });
  });

  it("publishes alerts.changed on the tenant's channel when its alerts change", async () => {
    const tenantId = await createTenant({ threshold: 60 });
    await createDevice(tenantId, 90);
    const received: string[] = [];
    const subscriber = redisClient.duplicate();
    await subscriber.connect();
    try {
      await subscriber.subscribe(tenantEventsChannel(tenantId), (message) =>
        received.push(message),
      );
      await sweep.sweep();
      await vi.waitFor(() => {
        expect(received).toEqual(['{"type":"alerts.changed"}']);
      });

      // Nothing changed: no event. A ping round trip lets any stray message arrive first.
      await sweep.sweep();
      await redisClient.ping();
      expect(received).toHaveLength(1);
    } finally {
      subscriber.destroy();
    }
  });

  it('keeps sweeping other tenants when one fails', async () => {
    // The smallest id, so the sweep reaches the broken tenant before the healthy one.
    const broken = await createTenant({ threshold: 30 }, '00000000-0000-4000-8000-000000000000');
    // A string where a sorted set should be: Redis answers WRONGTYPE for this tenant only.
    await redisClient.set(presenceKey(broken), 'oops');
    const healthy = await createTenant({ threshold: 30 });
    await createDevice(healthy, 120);

    expect(await openedFor(healthy)).toHaveLength(1);
  });
});
