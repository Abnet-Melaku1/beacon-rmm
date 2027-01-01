import { randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { CommandSigner } from '../src/commands/command-signer.js';
import { hashSecret } from '../src/devices/secrets.js';
import { testEnv } from './support/env.js';
import { startMigratedPostgres, type TestPostgres } from './support/postgres.js';

const VALID_DEVICE = { hostname: 'web-01', os: 'linux' };

describe('POST /v1/enrollments', () => {
  let postgres: TestPostgres;
  let pool: pg.Pool;
  let app: NestFastifyApplication;
  let tenantId: string;

  async function startApp(): Promise<NestFastifyApplication> {
    const newApp = await createApp(testEnv({ DATABASE_URL: postgres.url }));
    await newApp.init();
    return newApp;
  }

  beforeAll(async () => {
    postgres = await startMigratedPostgres();
    pool = new pg.Pool({ connectionString: postgres.url });
    tenantId = randomUUID();
    await pool.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [tenantId, 'Acme']);
    app = await startApp();
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
    await postgres.stop();
  });

  async function createToken(expiresIn = '1 hour'): Promise<string> {
    const token = `bcn_enroll_${randomUUID()}`;
    await pool.query(
      `INSERT INTO enrollment_tokens (tenant_id, token_hash, expires_at)
       VALUES ($1, $2, now() + $3::interval)`,
      [tenantId, hashSecret(token), expiresIn],
    );
    return token;
  }

  const enroll = (token: string | undefined, payload: object = VALID_DEVICE) =>
    app.inject({
      method: 'POST',
      url: '/v1/enrollments',
      headers: token === undefined ? {} : { authorization: `Bearer ${token}` },
      payload,
    });

  const countDevices = async (): Promise<number> => {
    const { rows } = await pool.query<{ count: number }>('SELECT count(*)::int FROM devices');
    return rows[0]?.count ?? 0;
  };

  it("creates the device in the token's tenant and stores only the credential hash", async () => {
    const response = await enroll(await createToken());

    expect(response.statusCode).toBe(201);
    expect(response.headers['cache-control']).toBe('no-store');
    const { deviceId, credential, commandSigningKey } = response.json<{
      deviceId: string;
      credential: string;
      commandSigningKey: unknown;
    }>();
    expect(credential).toMatch(/^bcn_device_[\w-]{43}$/);
    expect(commandSigningKey).toEqual(app.get(CommandSigner).publicKey);

    const { rows } = await pool.query('SELECT * FROM devices WHERE id = $1', [deviceId]);
    expect(rows).toEqual([
      expect.objectContaining({
        ...VALID_DEVICE,
        tenant_id: tenantId,
        credential_hash: hashSecret(credential),
      }),
    ]);
    expect(JSON.stringify(rows)).not.toContain(credential);
  });

  it('accepts a token only once', async () => {
    const token = await createToken();

    expect((await enroll(token)).statusCode).toBe(201);
    expect((await enroll(token)).statusCode).toBe(401);
  });

  it('creates one device when the same token is used by simultaneous requests', async () => {
    const token = await createToken();
    const devicesBefore = await countDevices();

    const responses = await Promise.all(Array.from({ length: 10 }, () => enroll(token)));

    expect(responses.filter(({ statusCode }) => statusCode === 201)).toHaveLength(1);
    expect(responses.filter(({ statusCode }) => statusCode === 401)).toHaveLength(9);
    expect(await countDevices()).toBe(devicesBefore + 1);
  });

  it('gives the same answer for missing, unknown and expired tokens', async () => {
    const responses = await Promise.all([
      enroll(undefined),
      enroll('bcn_enroll_unknown'),
      enroll(await createToken('-1 second')),
    ]);

    for (const response of responses) {
      expect(response.statusCode).toBe(401);
      expect(response.headers['www-authenticate']).toBe('Bearer');
      expect(response.json()).toMatchObject({
        detail: 'The enrollment token is invalid, expired or already used',
      });
    }
  });

  it.each([
    ['an unsupported OS', { ...VALID_DEVICE, os: 'beos' }],
    ['a hostname with a NUL character', { ...VALID_DEVICE, hostname: 'web\u000001' }],
    ['a missing hostname', { os: 'linux' }],
  ])('rejects %s without using up the token', async (_case, payload) => {
    const token = await createToken();

    expect((await enroll(token, payload)).statusCode).toBe(422);
    expect((await enroll(token)).statusCode).toBe(201);
  });

  it('limits requests from one address to 60 per minute', async () => {
    // Its own app, because the counters live in memory and would affect the other tests.
    const limitedApp = await startApp();
    const statusCodes: number[] = [];
    for (let request = 1; request <= 61; request++) {
      const response = await limitedApp.inject({ method: 'POST', url: '/v1/enrollments' });
      statusCodes.push(response.statusCode);
    }
    await limitedApp.close();

    expect(statusCodes.slice(0, 60)).not.toContain(429);
    expect(statusCodes[60]).toBe(429);
  });
});
