import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';

describe('health endpoints', () => {
  let postgres: StartedTestContainer;
  let redis: StartedTestContainer;
  let app: NestFastifyApplication;

  beforeAll(async () => {
    [postgres, redis] = await Promise.all([
      new GenericContainer('timescale/timescaledb:2.32.3-pg18')
        .withEnvironment({ POSTGRES_PASSWORD: 'test' })
        .withExposedPorts(5432)
        // Logged twice: once by the temporary init server, then by the real one.
        .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
        .start(),
      new GenericContainer('redis:8.12.2-alpine').withExposedPorts(6379).start(),
    ]);
    app = await createApp({
      NODE_ENV: 'test',
      HOST: '127.0.0.1',
      PORT: 3000,
      LOG_LEVEL: 'fatal',
      DATABASE_URL: `postgres://postgres:test@${postgres.getHost()}:${String(postgres.getMappedPort(5432))}/postgres`,
      REDIS_URL: `redis://${redis.getHost()}:${String(redis.getMappedPort(6379))}`,
    });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    await Promise.all([postgres.stop(), redis.stop()]);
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
    await redis.stop();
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
