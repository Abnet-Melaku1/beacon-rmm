import { randomUUID } from 'node:crypto';
import { SignJWT, UnsecuredJWT } from 'jose';
import { describe, expect, it } from 'vitest';
import { testEnv } from '../../test/support/env.js';
import type { Clock } from '../time/clock.js';
import {
  ACCESS_TOKEN_TTL_SECONDS,
  AccessTokenService,
  InvalidAccessTokenError,
  type UserIdentity,
} from './access-token.service.js';

const USER: UserIdentity = { userId: randomUUID(), tenantId: randomUUID(), role: 'technician' };

const settableClock = (start = new Date('2026-06-01T12:00:00Z')) => {
  let now = start;
  const clock: Clock = { now: () => now };
  return { clock, advance: (ms: number) => (now = new Date(now.getTime() + ms)) };
};

const service = (clock: Clock, secret = testEnv({}).JWT_SECRET) =>
  new AccessTokenService(testEnv({ JWT_SECRET: secret }), clock);

describe('AccessTokenService', () => {
  it('verifies the tokens it issues', async () => {
    const tokens = service(settableClock().clock);

    const { token, expiresIn } = await tokens.issue(USER);

    expect(expiresIn).toBe(ACCESS_TOKEN_TTL_SECONDS);
    await expect(tokens.verify(token)).resolves.toEqual(USER);
  });

  it('tells when a token expires', async () => {
    const tokens = service(settableClock(new Date('2026-06-01T12:00:00Z')).clock);
    const { token } = await tokens.issue(USER);

    await expect(tokens.verifyWithExpiry(token)).resolves.toEqual({
      user: USER,
      expiresAt: new Date('2026-06-01T12:15:00Z'),
    });
  });

  it('rejects a token once it has expired', async () => {
    const { clock, advance } = settableClock();
    const tokens = service(clock);
    const { token } = await tokens.issue(USER);

    advance(ACCESS_TOKEN_TTL_SECONDS * 1000 - 1000);
    await expect(tokens.verify(token)).resolves.toEqual(USER);

    advance(2000);
    await expect(tokens.verify(token)).rejects.toBeInstanceOf(InvalidAccessTokenError);
  });

  it('rejects a token signed with another secret', async () => {
    const { clock } = settableClock();
    const { token } = await service(clock, 'some-other-secret-that-is-long-enough-xyz').issue(USER);

    await expect(service(clock).verify(token)).rejects.toBeInstanceOf(InvalidAccessTokenError);
  });

  it('rejects an unsigned "alg: none" token', async () => {
    const { clock } = settableClock();
    const forged = new UnsecuredJWT({ tid: USER.tenantId, role: 'owner' })
      .setSubject(USER.userId)
      .setIssuer('beacon-api')
      .setAudience('beacon-dashboard')
      .setIssuedAt()
      .setExpirationTime('1h')
      .encode();

    await expect(service(clock).verify(forged)).rejects.toBeInstanceOf(InvalidAccessTokenError);
  });

  it('rejects a correctly signed token whose claims have the wrong shape', async () => {
    const { clock } = settableClock();
    const secret = new TextEncoder().encode(testEnv({}).JWT_SECRET);
    const token = await new SignJWT({ tid: USER.tenantId, role: 'superuser' })
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(USER.userId)
      .setIssuer('beacon-api')
      .setAudience('beacon-dashboard')
      .setIssuedAt(clock.now())
      .setExpirationTime('1h')
      .sign(secret);

    await expect(service(clock).verify(token)).rejects.toBeInstanceOf(InvalidAccessTokenError);
  });

  it.each([
    ['no token', undefined],
    ['garbage', 'not.a.jwt'],
  ])('rejects %s', async (_case, token) => {
    await expect(service(settableClock().clock).verify(token)).rejects.toBeInstanceOf(
      InvalidAccessTokenError,
    );
  });
});
