import { randomUUID } from 'node:crypto';
import { Inject, Injectable, Logger } from '@nestjs/common';
import { generateSecret, hashSecret, REFRESH_TOKEN_PREFIX } from '../devices/secrets.js';
import { DomainError } from '../http/domain-error.js';
import { CLOCK, type Clock } from '../time/clock.js';
import { type AccessToken, AccessTokenService } from './access-token.service.js';
import { AuthRepository } from './auth.repository.js';
import { verifyAgainstDummy, verifyPassword } from './password.js';

export const REFRESH_TOKEN_TTL_MS = 7 * 24 * 60 * 60 * 1000;

export interface Session {
  readonly accessToken: AccessToken;
  readonly refreshToken: string;
  readonly refreshExpiresAt: Date;
}

// One message for unknown email and wrong password, so the answer does not reveal accounts.
export class InvalidLoginError extends DomainError {
  readonly kind = 'unauthenticated';

  constructor() {
    super('The email or password is incorrect');
  }
}

export class InvalidRefreshTokenError extends DomainError {
  readonly kind = 'unauthenticated';

  constructor() {
    super('The session has expired or was ended; log in again');
  }
}

@Injectable()
export class AuthService {
  private readonly logger = new Logger(AuthService.name);

  constructor(
    private readonly repository: AuthRepository,
    private readonly accessTokens: AccessTokenService,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  async login(email: string, password: string): Promise<Session> {
    const user = await this.repository.findCredentials(email);
    const valid =
      user === undefined
        ? await verifyAgainstDummy(password)
        : await verifyPassword(password, user.passwordHash);
    if (user === undefined || !valid) throw new InvalidLoginError();

    const refresh = this.newRefreshToken();
    await this.repository.createRefreshToken({
      userId: user.userId,
      familyId: randomUUID(),
      tokenHash: refresh.tokenHash,
      expiresAt: refresh.expiresAt,
    });
    return this.session(user, refresh);
  }

  async refresh(presented: string | undefined): Promise<Session> {
    if (!presented?.startsWith(REFRESH_TOKEN_PREFIX)) throw new InvalidRefreshTokenError();

    const next = this.newRefreshToken();
    const result = await this.repository.rotate(hashSecret(presented), this.clock.now(), {
      tokenHash: next.tokenHash,
      expiresAt: next.expiresAt,
    });
    if (result.outcome === 'reused') {
      // Worth an alert later: either a stolen token or a client that refreshed twice at once.
      this.logger.warn('Refresh token used twice; its session was revoked');
    }
    if (result.outcome !== 'rotated') throw new InvalidRefreshTokenError();
    return this.session(result.user, next);
  }

  async logout(presented: string | undefined): Promise<void> {
    if (!presented?.startsWith(REFRESH_TOKEN_PREFIX)) return;
    await this.repository.revokeFamilyOf(hashSecret(presented), this.clock.now());
  }

  private newRefreshToken() {
    const token = generateSecret(REFRESH_TOKEN_PREFIX);
    return {
      token,
      tokenHash: hashSecret(token),
      expiresAt: new Date(this.clock.now().getTime() + REFRESH_TOKEN_TTL_MS),
    };
  }

  private async session(
    user: Parameters<AccessTokenService['issue']>[0],
    refresh: ReturnType<AuthService['newRefreshToken']>,
  ): Promise<Session> {
    return {
      accessToken: await this.accessTokens.issue({
        userId: user.userId,
        tenantId: user.tenantId,
        role: user.role,
      }),
      refreshToken: refresh.token,
      refreshExpiresAt: refresh.expiresAt,
    };
  }
}
