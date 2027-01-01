import { generateKeyPairSync } from 'node:crypto';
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

  describe('COMMAND_SIGNING_KEY', () => {
    const der = (type: 'ed25519' | 'x25519') =>
      generateKeyPairSync(type as 'ed25519')
        .privateKey.export({ format: 'der', type: 'pkcs8' })
        .toString('base64');

    it('accepts an Ed25519 key, and its absence (the worker has none)', () => {
      const COMMAND_SIGNING_KEY = der('ed25519');
      expect(loadEnv({ ...validEnv, COMMAND_SIGNING_KEY }).COMMAND_SIGNING_KEY).toBe(
        COMMAND_SIGNING_KEY,
      );
      expect(loadEnv(validEnv).COMMAND_SIGNING_KEY).toBeUndefined();
    });

    it.each([
      ['another key type', der('x25519')],
      ['garbage', 'bm90IGEga2V5'],
      ['an empty value', ''],
    ])('rejects %s without printing it', (_case, COMMAND_SIGNING_KEY) => {
      const load = () => loadEnv({ ...validEnv, COMMAND_SIGNING_KEY });
      expect(load).toThrow(/COMMAND_SIGNING_KEY/);
      if (COMMAND_SIGNING_KEY !== '') {
        expect(load).toThrow(
          expect.not.objectContaining({
            message: expect.stringContaining(COMMAND_SIGNING_KEY) as string,
          }),
        );
      }
    });
  });
});
