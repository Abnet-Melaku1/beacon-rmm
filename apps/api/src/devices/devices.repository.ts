import { Injectable } from '@nestjs/common';
import { and, eq, gt, isNull, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service.js';
import { devices, enrollmentTokens } from '../database/schema.js';

export type NewDevice = Pick<typeof devices.$inferInsert, 'hostname' | 'os' | 'credentialHash'>;

export interface DeviceIdentity {
  id: string;
  tenantId: string;
}

@Injectable()
export class DevicesRepository {
  constructor(private readonly database: DatabaseService) {}

  /**
   * Uses up the token and creates the device in one transaction, so a failed insert leaves the
   * token usable. Returns undefined when the token is unknown, expired or already used.
   * As the system: the token is what tells us the tenant.
   */
  async enroll(tokenHash: string, device: NewDevice): Promise<DeviceIdentity | undefined> {
    return this.database.asSystem(async (tx) => {
      // Check and claim in a single UPDATE: with a separate SELECT, two simultaneous requests
      // could both see an unused token.
      const [token] = await tx
        .update(enrollmentTokens)
        .set({ usedAt: sql`now()` })
        .where(
          and(
            eq(enrollmentTokens.tokenHash, tokenHash),
            isNull(enrollmentTokens.usedAt),
            gt(enrollmentTokens.expiresAt, sql`now()`),
          ),
        )
        .returning({ tenantId: enrollmentTokens.tenantId });
      if (token === undefined) return undefined;

      const [enrolled] = await tx
        .insert(devices)
        .values({ ...device, tenantId: token.tenantId })
        .returning({ id: devices.id, tenantId: devices.tenantId });
      return enrolled;
    });
  }

  /** As the system: the credential is what tells us the device and its tenant. */
  async findByCredentialHash(credentialHash: string): Promise<DeviceIdentity | undefined> {
    const [device] = await this.database.asSystem((tx) =>
      tx
        .select({ id: devices.id, tenantId: devices.tenantId })
        .from(devices)
        .where(eq(devices.credentialHash, credentialHash)),
    );
    return device;
  }
}
