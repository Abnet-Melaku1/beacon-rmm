import { Injectable } from '@nestjs/common';
import { and, asc, eq, gt, inArray, isNotNull, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service.js';
import { commands } from '../database/schema.js';

const envelope = {
  id: commands.id,
  createdAt: commands.createdAt,
  payload: commands.signedPayload,
  signature: commands.signature,
  keyId: commands.signingKeyId,
};

export interface Envelope {
  id: string;
  payload: string;
  signature: string;
  keyId: string;
}

type Row = { id: string; createdAt: Date } & {
  [K in 'payload' | 'signature' | 'keyId']: string | null;
};

/** Oldest first, and only signed rows: the query filters on it, this tells the type. */
const toEnvelopes = (rows: Row[]): Envelope[] =>
  rows
    .sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
    .flatMap(({ id, payload, signature, keyId }) =>
      payload !== null && signature !== null && keyId !== null
        ? [{ id, payload, signature, keyId }]
        : [],
    );

const deliverable = (now: Date) => and(gt(commands.expiresAt, now), isNotNull(commands.signature));

@Injectable()
export class CommandDeliveryRepository {
  constructor(private readonly database: DatabaseService) {}

  /**
   * Marks the device's pending commands as sent and returns them, oldest first. Each command is
   * claimed by exactly one caller: two instances, or a hint and a sweep at once, can't both send
   * it, since the UPDATE only takes rows still pending and SKIP LOCKED passes over rows another
   * transaction is claiming right now.
   */
  async claimPending(tenantId: string, deviceId: string, now: Date): Promise<Envelope[]> {
    const rows = await this.database.withTenant(tenantId, (tx) => {
      const pending = tx
        .select({ id: commands.id })
        .from(commands)
        .where(
          and(eq(commands.deviceId, deviceId), eq(commands.status, 'pending'), deliverable(now)),
        )
        .for('update', { skipLocked: true });
      return tx
        .update(commands)
        .set({ status: 'sent', sentAt: now })
        .where(inArray(commands.id, pending))
        .returning(envelope);
    });
    return toEnvelopes(rows);
  }

  /**
   * Sent but not finished and not expired: after a reconnect they go out again, since the old
   * socket may have died with them in its buffer. The agent drops those it already has.
   */
  async unfinished(tenantId: string, deviceId: string, now: Date): Promise<Envelope[]> {
    const rows = await this.database.withTenant(tenantId, (tx) =>
      tx
        .select(envelope)
        .from(commands)
        .where(and(eq(commands.deviceId, deviceId), eq(commands.status, 'sent'), deliverable(now)))
        .orderBy(asc(commands.createdAt)),
    );
    return toEnvelopes(rows);
  }

  /** Of these devices, the ones with a command waiting: the sweep's one query for all of them. */
  async devicesWithPending(deviceIds: string[], now: Date): Promise<string[]> {
    if (deviceIds.length === 0) return [];
    // Across tenants, as the ingestion worker does: it reads ids only, then delivers per tenant.
    const rows = await this.database.asSystem((tx) =>
      tx
        .selectDistinct({ deviceId: commands.deviceId })
        .from(commands)
        .where(
          and(
            eq(commands.status, 'pending'),
            deliverable(now),
            sql`${commands.deviceId} = ANY(${sql.param(deviceIds)}::uuid[])`,
          ),
        ),
    );
    return rows.map((row) => row.deviceId);
  }
}
