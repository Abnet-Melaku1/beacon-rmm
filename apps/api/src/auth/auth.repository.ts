import { Injectable } from '@nestjs/common';
import { and, eq, gt, isNull } from 'drizzle-orm';
import { DatabaseService, type Transaction } from '../database/database.service.js';
import { refreshTokens, users } from '../database/schema.js';
import type { UserIdentity } from './access-token.service.js';

export interface UserCredentials extends UserIdentity {
  readonly passwordHash: string;
}

export interface NewRefreshToken {
  readonly userId: string;
  readonly familyId: string;
  readonly tokenHash: string;
  readonly expiresAt: Date;
}

export type RotationResult =
  | { readonly outcome: 'rotated'; readonly user: UserIdentity }
  | { readonly outcome: 'reused' | 'invalid' };

/** Everything here runs as the system: these are the steps that find out who someone is. */
@Injectable()
export class AuthRepository {
  constructor(private readonly database: DatabaseService) {}

  async findCredentials(email: string): Promise<UserCredentials | undefined> {
    const [user] = await this.database.asSystem((tx) =>
      tx
        .select({
          userId: users.id,
          tenantId: users.tenantId,
          role: users.role,
          passwordHash: users.passwordHash,
        })
        .from(users)
        .where(eq(users.email, email)),
    );
    return user;
  }

  async createRefreshToken(token: NewRefreshToken): Promise<void> {
    await this.database.asSystem((tx) => tx.insert(refreshTokens).values(token));
  }

  /**
   * Uses up the presented token and stores its successor in the same family, in one transaction.
   * A token that was already used means two parties hold it, so the whole family is revoked: the
   * thief and the real user both have to log in again, and only the real user can.
   */
  async rotate(
    presentedHash: string,
    now: Date,
    next: Omit<NewRefreshToken, 'userId' | 'familyId'>,
  ): Promise<RotationResult> {
    return this.database.asSystem(async (tx) => {
      // Check and claim in one UPDATE, so two requests with the same token cannot both win.
      const [claimed] = await tx
        .update(refreshTokens)
        .set({ usedAt: now })
        .where(
          and(
            eq(refreshTokens.tokenHash, presentedHash),
            isNull(refreshTokens.usedAt),
            isNull(refreshTokens.revokedAt),
            gt(refreshTokens.expiresAt, now),
          ),
        )
        .returning({ userId: refreshTokens.userId, familyId: refreshTokens.familyId });

      if (claimed === undefined) {
        const [known] = await tx
          .select({ familyId: refreshTokens.familyId, usedAt: refreshTokens.usedAt })
          .from(refreshTokens)
          .where(eq(refreshTokens.tokenHash, presentedHash));
        if (known?.usedAt == null) return { outcome: 'invalid' };

        await this.revokeFamilyIn(tx, known.familyId, now);
        return { outcome: 'reused' };
      }

      // Read the role now, not from the old token, so a demotion applies at the next refresh.
      const [user] = await tx
        .select({ userId: users.id, tenantId: users.tenantId, role: users.role })
        .from(users)
        .where(eq(users.id, claimed.userId));
      if (user === undefined) return { outcome: 'invalid' };

      await tx
        .insert(refreshTokens)
        .values({ ...next, userId: user.userId, familyId: claimed.familyId });
      return { outcome: 'rotated', user };
    });
  }

  /** Ends the login the token belongs to, whatever state the token is in. */
  async revokeFamilyOf(tokenHash: string, now: Date): Promise<void> {
    await this.database.asSystem(async (tx) => {
      const [token] = await tx
        .select({ familyId: refreshTokens.familyId })
        .from(refreshTokens)
        .where(eq(refreshTokens.tokenHash, tokenHash));
      if (token !== undefined) await this.revokeFamilyIn(tx, token.familyId, now);
    });
  }

  private async revokeFamilyIn(tx: Transaction, familyId: string, now: Date): Promise<void> {
    await tx
      .update(refreshTokens)
      .set({ revokedAt: now })
      .where(and(eq(refreshTokens.familyId, familyId), isNull(refreshTokens.revokedAt)));
  }
}
