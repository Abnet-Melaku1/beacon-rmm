import { describe, expect, it } from 'vitest';
import { InvalidEnvError, loadEnv } from './env.js';

const validEnv = {
  NODE_ENV: 'test',
  DATABASE_URL: 'postgres://user:pass@localhost:5432/db',
  REDIS_URL: 'redis://localhost:6379',
  JWT_SECRET: 'x'.repeat(32),
};

describe('loadEnv', () => {
  it('applies defaults and converts PORT to a number', () => {
    expect(loadEnv({ ...validEnv, PORT: '8080' })).toMatchObject({
      HOST: '127.0.0.1',
      PORT: 8080,
      LOG_LEVEL: 'info',
    });
  });

  it('reports every missing variable at once', () => {
    expect(() => loadEnv({})).toThrow(
      /NODE_ENV[\s\S]*DATABASE_URL[\s\S]*REDIS_URL[\s\S]*JWT_SECRET/,
    );
  });

  it.each(['', '0', '65536', '80.5', 'abc'])('rejects PORT=%j', (PORT) => {
    expect(() => loadEnv({ ...validEnv, PORT })).toThrow(InvalidEnvError);
  });

  it('never includes a rejected value in the error', () => {
    const DATABASE_URL = 'mysql://root:s3cret@localhost/db';
    expect(() => loadEnv({ ...validEnv, DATABASE_URL })).toThrow(
      expect.not.objectContaining({ message: expect.stringContaining('s3cret') as string }),
    );
  });
});
