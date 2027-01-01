import { generateKeyPairSync } from 'node:crypto';
import type { Env } from '../../src/config/env.js';

// One per test process, generated: no key, not even a test one, is committed.
export const TEST_SIGNING_KEY = generateKeyPairSync('ed25519')
  .privateKey.export({ format: 'der', type: 'pkcs8' })
  .toString('base64');

// Nothing listens on port 1, so a test that doesn't pass a real URL sees a dependency that is down.
export function testEnv(overrides: Partial<Env>): Env {
  return {
    NODE_ENV: 'test',
    HOST: '127.0.0.1',
    PORT: 3000,
    LOG_LEVEL: 'fatal',
    DATABASE_URL: 'postgres://127.0.0.1:1/none',
    REDIS_URL: 'redis://127.0.0.1:1',
    JWT_SECRET: 'test-only-secret-that-is-long-enough-0123456789',
    COMMAND_SIGNING_KEY: TEST_SIGNING_KEY,
    ...overrides,
  };
}
