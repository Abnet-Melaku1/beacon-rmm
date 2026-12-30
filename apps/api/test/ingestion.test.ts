import { randomUUID } from 'node:crypto';
import type { INestApplicationContext } from '@nestjs/common';
import pg from 'pg';
import { createClient } from 'redis';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  HEARTBEAT_MESSAGE_FIELD,
  HEARTBEAT_STREAM,
  type HeartbeatMessage,
} from '../src/heartbeats/heartbeat-message.js';
import { tenantEventsChannel } from '../src/events/tenant-events.js';
import { createWorker } from '../src/worker-app.js';
import { testEnv } from './support/env.js';
import { startMigratedPostgres, type TestPostgres } from './support/postgres.js';
import { startRedis, type TestRedis } from './support/redis.js';

const DEAD_LETTER_STREAM = `${HEARTBEAT_STREAM}:dead`;
// Short waits, so the tests don't sit through production timings.
const FAST = { blockMs: 100, claimIdleMs: 200, retryBaseMs: 20, retryMaxMs: 100 };

describe('ingestion worker', () => {
  let postgres: TestPostgres;
  let redis: TestRedis;
  let pool: pg.Pool;
  let redisClient: ReturnType<typeof createClient>;
  let worker: INestApplicationContext;
  let tenantId: string;
  let deviceId: string;

  beforeAll(async () => {
    [postgres, redis] = await Promise.all([startMigratedPostgres(), startRedis()]);
    pool = new pg.Pool({ connectionString: postgres.url });
    redisClient = createClient({ url: redis.url });
    await redisClient.connect();
    tenantId = randomUUID();
    deviceId = randomUUID();
    await pool.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [tenantId, 'Acme']);
    await pool.query(
      `INSERT INTO devices (id, tenant_id, hostname, os, credential_hash)
       VALUES ($1, $2, 'web-01', 'linux', repeat('a', 64))`,
      [deviceId, tenantId],
    );
    worker = await startWorker('worker-1');
  });

  afterAll(async () => {
    await worker.close();
    redisClient.destroy();
    await pool.end();
    await Promise.all([postgres.stop(), redis.container.stop()]);
  });

  beforeEach(async () => {
    await pool.query('TRUNCATE metrics');
    await redisClient.del(DEAD_LETTER_STREAM);
  });

  const startWorker = (consumerName: string) =>
    createWorker(
      testEnv({ DATABASE_URL: postgres.url, REDIS_URL: redis.url, LOG_LEVEL: 'fatal' }),
      { ingestion: { ...FAST, consumerName } },
    );

  let nextSecond = 0;
  const heartbeat = (overrides: Partial<HeartbeatMessage> = {}): HeartbeatMessage => ({
    tenantId,
    deviceId,
    // A distinct time for each one, so they are separate rows.
    receivedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, nextSecond++)).toISOString(),
    cpuPercent: 12.5,
    memory: { usedBytes: 4, totalBytes: 8 },
    disk: { usedBytes: 50, totalBytes: 100 },
    ...overrides,
  });

  const enqueue = (data: unknown) =>
    redisClient.xAdd(HEARTBEAT_STREAM, '*', {
      [HEARTBEAT_MESSAGE_FIELD]: typeof data === 'string' ? data : JSON.stringify(data),
    });

  const storedRows = async (): Promise<number> => {
    const { rows } = await pool.query<{ count: number }>('SELECT count(*)::int FROM metrics');
    return rows[0]?.count ?? 0;
  };

  const waitForRows = (count: number) =>
    vi.waitFor(async () => {
      expect(await storedRows()).toBe(count);
    });

  const waitForEmptyStream = () =>
    vi.waitFor(async () => {
      expect(await redisClient.xLen(HEARTBEAT_STREAM)).toBe(0);
    });

  it('stores queued heartbeats and removes them from the stream', async () => {
    await Promise.all([enqueue(heartbeat()), enqueue(heartbeat()), enqueue(heartbeat())]);

    await waitForRows(3);
    await waitForEmptyStream();
    const { rows } = await pool.query('SELECT * FROM metrics LIMIT 1');
    expect(rows[0]).toMatchObject({ tenant_id: tenantId, device_id: deviceId, cpu_percent: 12.5 });
  });

  it("tells the tenant's dashboards once the heartbeats are stored", async () => {
    const storedWhenTold: number[] = [];
    const subscriber = redisClient.duplicate();
    await subscriber.connect();
    try {
      await subscriber.subscribe(tenantEventsChannel(tenantId), (message) => {
        expect(message).toBe('{"type":"devices.changed"}');
        void storedRows().then((count) => storedWhenTold.push(count));
      });
      await enqueue(heartbeat());

      // The worker publishes only after the batch is committed and acknowledged.
      await vi.waitFor(() => {
        expect(storedWhenTold).toEqual([1]);
      });
    } finally {
      subscriber.destroy();
    }
  });

  it('stores a redelivered heartbeat only once', async () => {
    const sameHeartbeat = heartbeat();
    await enqueue(sameHeartbeat);
    await waitForRows(1);

    await enqueue(sameHeartbeat);

    await waitForEmptyStream();
    expect(await storedRows()).toBe(1);
  });

  it('sets aside messages it can never store, and stores the rest of the batch', async () => {
    await Promise.all([
      enqueue(heartbeat()),
      enqueue('{not json'),
      // Valid shape, but the database refuses it: the device doesn't exist.
      enqueue(heartbeat({ deviceId: randomUUID() })),
      enqueue(heartbeat()),
    ]);

    await waitForRows(2);
    await waitForEmptyStream();
    const deadLetters = await redisClient.xRange(DEAD_LETTER_STREAM, '-', '+');
    expect((deadLetters ?? []).map(({ message }) => message['reason']).sort()).toEqual([
      'invalid message',
      'rejected by the database',
    ]);
  });

  it('keeps heartbeats while Postgres refuses writes, and stores them afterwards', async () => {
    // Simulates an outage: every insert fails with an error that is worth retrying.
    await pool.query('ALTER TABLE metrics RENAME TO metrics_unavailable');
    await enqueue(heartbeat());
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(await redisClient.xLen(HEARTBEAT_STREAM)).toBe(1);

    await pool.query('ALTER TABLE metrics_unavailable RENAME TO metrics');

    await waitForRows(1);
    await waitForEmptyStream();
  });

  it('takes over heartbeats left behind by a consumer that crashed', async () => {
    // Read by a consumer that then disappears without acknowledging.
    await worker.close();
    await enqueue(heartbeat());
    await redisClient.xReadGroup('ingestion', 'crashed-worker', { key: HEARTBEAT_STREAM, id: '>' });
    worker = await startWorker('worker-2');

    await waitForRows(1);
    await waitForEmptyStream();
  });
});
