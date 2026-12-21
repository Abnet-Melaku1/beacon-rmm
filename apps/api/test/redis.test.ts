import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { RedisService } from '../src/redis/redis.service.js';
import { testEnv } from './support/env.js';
import { startRedis, type TestRedis } from './support/redis.js';

describe('RedisService', () => {
  let server: TestRedis;
  let redis: RedisService;

  beforeAll(async () => {
    server = await startRedis();
    redis = new RedisService(testEnv({ REDIS_URL: server.url }));
    redis.onModuleInit();
    await vi.waitFor(() => redis.ping(), { timeout: 10_000 });
  });

  afterAll(async () => {
    redis.onApplicationShutdown();
    await server.container.stop();
  });

  it('gives up on a command that Redis received but does not answer', async () => {
    // Longer than our command timeout: without one, the ping would wait and then succeed.
    await server.container.exec(['redis-cli', 'CLIENT', 'PAUSE', '5000', 'ALL']);

    await expect(redis.ping()).rejects.toThrow();
  });
});
