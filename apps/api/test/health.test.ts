import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { testEnv } from './support/env.js';
import { startMigratedPostgres, type TestPostgres } from './support/postgres.js';
import { startRedis, type TestRedis } from './support/redis.js';

describe('health endpoints', () => {
  let postgres: TestPostgres;
  let redis: TestRedis;
  let app: NestFastifyApplication;

  beforeAll(async () => {
    [postgres, redis] = await Promise.all([startMigratedPostgres(), startRedis()]);
    app = await createApp(testEnv({ DATABASE_URL: postgres.url, REDIS_URL: redis.url }));
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    await Promise.all([postgres.stop(), redis.container.stop()]);
  });

  it('is ready when Postgres and Redis are reachable', async () => {
    // Redis connects in the background, so wait for it instead of assuming it's done.
    await expect
      .poll(async () => (await app.inject('/health/ready')).statusCode, { timeout: 10_000 })
      .toBe(200);
    expect((await app.inject('/health/ready')).json()).toEqual({
      status: 'ready',
      checks: { postgres: 'up', redis: 'up' },
    });
  });

  it('stays alive but stops being ready when dependencies go down', async () => {
    await redis.container.stop();
    const withoutRedis = await app.inject('/health/ready');
    expect(withoutRedis.statusCode).toBe(503);
    expect(withoutRedis.json()).toEqual({
      status: 'not_ready',
      checks: { postgres: 'up', redis: 'down' },
    });

    await postgres.stop();
    expect((await app.inject('/health/ready')).json()).toEqual({
      status: 'not_ready',
      checks: { postgres: 'down', redis: 'down' },
    });
    expect((await app.inject('/health/live')).statusCode).toBe(200);
  });
});
