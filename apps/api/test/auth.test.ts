import { randomInt, randomUUID } from 'node:crypto';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { REFRESH_COOKIE } from '../src/auth/auth.controller.js';
import { REFRESH_TOKEN_TTL_MS } from '../src/auth/auth.service.js';
import { hashPassword } from '../src/auth/password.js';
import type { UserRole } from '../src/database/schema.js';
import type { Clock } from '../src/time/clock.js';
import { testEnv } from './support/env.js';
import { startMigratedPostgres, type TestPostgres } from './support/postgres.js';

const PASSWORD = 'correct horse battery staple';

describe('auth', () => {
  let postgres: TestPostgres;
  let pool: pg.Pool;
  let app: NestFastifyApplication;
  let now = new Date('2026-06-01T12:00:00Z');
  const clock: Clock = { now: () => now };
  let passwordHash: string;

  beforeAll(async () => {
    postgres = await startMigratedPostgres();
    pool = new pg.Pool({ connectionString: postgres.url });
    app = await createApp(testEnv({ DATABASE_URL: postgres.url }), { clock });
    app.useLogger(false);
    await app.init();
    passwordHash = await hashPassword(PASSWORD);
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
    await postgres.stop();
  });

  const createUser = async (role: UserRole = 'viewer') => {
    const tenantId = randomUUID();
    await pool.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [tenantId, 'Acme']);
    const email = `${randomUUID()}@example.com`;
    const { rows } = await pool.query<{ id: string }>(
      'INSERT INTO users (tenant_id, email, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING id',
      [tenantId, email, passwordHash, role],
    );
    return { id: rows[0]?.id ?? '', email };
  };

  // A fresh address per call, so only the rate-limit test runs into the login limit.
  const randomAddress = () => `10.${String(randomInt(256))}.${String(randomInt(256))}.1`;

  const login = (email: string, password = PASSWORD, remoteAddress = randomAddress()) =>
    app.inject({
      method: 'POST',
      url: '/v1/auth/login',
      payload: { email, password },
      remoteAddress,
    });

  const withCookie = (path: 'refresh' | 'logout', token?: string) =>
    app.inject({
      method: 'POST',
      url: `/v1/auth/${path}`,
      cookies: token === undefined ? {} : { [REFRESH_COOKIE]: token },
    });

  const refreshCookie = (response: Awaited<ReturnType<typeof login>>) =>
    response.cookies.find((cookie) => cookie.name === REFRESH_COOKIE);

  const me = (accessToken: string) =>
    app.inject({
      method: 'GET',
      url: '/v1/users/me',
      headers: { authorization: `Bearer ${accessToken}` },
    });

  const accessTokenOf = (response: Awaited<ReturnType<typeof login>>): string =>
    response.json<{ accessToken: string }>().accessToken;

  it('logs in: an access token in the body, the refresh token in a locked-down cookie', async () => {
    const user = await createUser();

    const response = await login(user.email);

    expect(response.statusCode).toBe(200);
    expect(response.headers['cache-control']).toBe('no-store');
    expect(response.json()).toMatchObject({ tokenType: 'Bearer', expiresIn: 900 });
    expect(refreshCookie(response)?.value).toMatch(/^bcn_refresh_/);
    expect(refreshCookie(response)).toMatchObject({
      httpOnly: true,
      secure: true,
      sameSite: 'Strict',
      path: '/v1/auth',
    });
    expect((await me(accessTokenOf(response))).json()).toMatchObject({ id: user.id });
  });

  it('accepts the email in any case', async () => {
    const user = await createUser();

    expect((await login(`  ${user.email.toUpperCase()} `)).statusCode).toBe(200);
  });

  it('answers a wrong password and an unknown email the same way', async () => {
    const user = await createUser();

    const wrongPassword = await login(user.email, 'wrong');
    const unknownEmail = await login('nobody@example.com');

    expect(wrongPassword.statusCode).toBe(401);
    expect(unknownEmail.statusCode).toBe(401);
    expect(wrongPassword.json<{ detail: string }>().detail).toBe(
      unknownEmail.json<{ detail: string }>().detail,
    );
  });

  it('swaps the refresh token for a new one on every refresh', async () => {
    const first = refreshCookie(await login((await createUser()).email))?.value;

    const response = await withCookie('refresh', first);
    const second = refreshCookie(response)?.value;

    expect(response.statusCode).toBe(200);
    expect(second).toMatch(/^bcn_refresh_/);
    expect(second).not.toBe(first);
    expect((await withCookie('refresh', second)).statusCode).toBe(200);
  });

  it('ends the whole session when a used refresh token comes back', async () => {
    const stolen = refreshCookie(await login((await createUser()).email))?.value;
    const current = refreshCookie(await withCookie('refresh', stolen))?.value;

    expect((await withCookie('refresh', stolen)).statusCode).toBe(401);
    // The real user's newer token died with it.
    expect((await withCookie('refresh', current)).statusCode).toBe(401);
  });

  it('puts a changed role into the next access token', async () => {
    const user = await createUser('admin');
    const token = refreshCookie(await login(user.email))?.value;
    await pool.query("UPDATE users SET role = 'viewer' WHERE id = $1", [user.id]);

    const refreshed = await withCookie('refresh', token);

    expect((await me(accessTokenOf(refreshed))).json()).toMatchObject({ role: 'viewer' });
  });

  it('logs out: the cookie is cleared and its token stops working', async () => {
    const token = refreshCookie(await login((await createUser()).email))?.value;

    const response = await withCookie('logout', token);

    expect(response.statusCode).toBe(204);
    expect(refreshCookie(response)).toMatchObject({ value: '', path: '/v1/auth' });
    expect((await withCookie('refresh', token)).statusCode).toBe(401);
  });

  it.each([
    ['no cookie', undefined],
    ['an unknown token', `bcn_refresh_${randomUUID()}`],
    ['a value without the prefix', 'garbage'],
  ])('refuses to refresh with %s', async (_case, token) => {
    expect((await withCookie('refresh', token)).statusCode).toBe(401);
  });

  it('refuses a refresh token once it has expired', async () => {
    const token = refreshCookie(await login((await createUser()).email))?.value;

    now = new Date(now.getTime() + REFRESH_TOKEN_TTL_MS + 1000);

    expect((await withCookie('refresh', token)).statusCode).toBe(401);
  });

  it('allows 10 login attempts a minute from one address', async () => {
    const statuses = [];
    for (let attempt = 0; attempt < 11; attempt++) {
      statuses.push((await login('nobody@example.com', 'wrong', '192.0.2.1')).statusCode);
    }

    expect(statuses.slice(0, 10)).toEqual(Array<number>(10).fill(401));
    expect(statuses[10]).toBe(429);
  });
});
