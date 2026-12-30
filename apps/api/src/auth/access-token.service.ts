import { Inject, Injectable } from '@nestjs/common';
import { errors, jwtVerify, SignJWT } from 'jose';
import { z } from 'zod';
import { ENV } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import { USER_ROLES, type UserRole } from '../database/schema.js';
import { DomainError } from '../http/domain-error.js';
import { CLOCK, type Clock } from '../time/clock.js';

/** Short, because a stolen access token works until it expires: there is no revoke list. */
export const ACCESS_TOKEN_TTL_SECONDS = 15 * 60;

const ISSUER = 'beacon-api';
const AUDIENCE = 'beacon-dashboard';
const ALGORITHM = 'HS256';

/** Who made the request. Taken only from a verified token, never from the request body. */
export interface UserIdentity {
  readonly userId: string;
  readonly tenantId: string;
  readonly role: UserRole;
}

export interface VerifiedAccessToken {
  readonly user: UserIdentity;
  readonly expiresAt: Date;
}

export interface AccessToken {
  readonly token: string;
  readonly expiresIn: number;
}

// A valid signature proves we wrote the token, not that it has the shape this version expects.
const claimsSchema = z.object({
  exp: z.number(),
  sub: z.uuid(),
  tid: z.uuid(),
  role: z.enum(USER_ROLES),
});

export class InvalidAccessTokenError extends DomainError {
  readonly kind = 'unauthenticated';

  constructor() {
    super('The access token is missing, invalid or expired');
  }
}

@Injectable()
export class AccessTokenService {
  private readonly secret: Uint8Array;

  constructor(
    @Inject(ENV) env: Env,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {
    this.secret = new TextEncoder().encode(env.JWT_SECRET);
  }

  async issue(user: UserIdentity): Promise<AccessToken> {
    const now = Math.floor(this.clock.now().getTime() / 1000);
    const token = await new SignJWT({ tid: user.tenantId, role: user.role })
      .setProtectedHeader({ alg: ALGORITHM })
      .setSubject(user.userId)
      .setIssuer(ISSUER)
      .setAudience(AUDIENCE)
      .setIssuedAt(now)
      .setExpirationTime(now + ACCESS_TOKEN_TTL_SECONDS)
      .sign(this.secret);
    return { token, expiresIn: ACCESS_TOKEN_TTL_SECONDS };
  }

  async verify(token: string | undefined): Promise<UserIdentity> {
    return (await this.verifyWithExpiry(token)).user;
  }

  /** For connections that outlive a request: they must end when the token does. */
  async verifyWithExpiry(token: string | undefined): Promise<VerifiedAccessToken> {
    if (token === undefined) throw new InvalidAccessTokenError();
    try {
      const { payload } = await jwtVerify(token, this.secret, {
        // Pinning the algorithm blocks "alg: none" and key-confusion tricks.
        algorithms: [ALGORITHM],
        issuer: ISSUER,
        audience: AUDIENCE,
        currentDate: this.clock.now(),
        requiredClaims: ['exp', 'iat'],
      });
      const claims = claimsSchema.parse(payload);
      return {
        user: { userId: claims.sub, tenantId: claims.tid, role: claims.role },
        expiresAt: new Date(claims.exp * 1000),
      };
    } catch (error) {
      if (error instanceof errors.JOSEError || error instanceof z.ZodError) {
        throw new InvalidAccessTokenError();
      }
      throw error;
    }
  }
}
