import type { CreateCommandRequest } from '@beacon/shared';
import { Injectable } from '@nestjs/common';
import { desc, eq, type SQL, sql } from 'drizzle-orm';
import { appendAuditEntry } from '../audit/audit-log.repository.js';
import { DatabaseService, type Transaction } from '../database/database.service.js';
import { commands, devices, users } from '../database/schema.js';
import { CommandSigner } from './command-signer.js';

export interface NewCommand {
  tenantId: string;
  deviceId: string;
  userId: string;
  request: CreateCommandRequest;
  idempotencyKey: string | undefined;
  now: Date;
  expiresAt: Date;
}

export type StoredCommand = NonNullable<
  Awaited<ReturnType<CommandsRepository['listForDevice']>>
>[number];

export type CreateOutcome =
  | { outcome: 'created' | 'replayed'; command: StoredCommand }
  | { outcome: 'device_not_found' }
  | { outcome: 'key_reused' };

@Injectable()
export class CommandsRepository {
  constructor(
    private readonly database: DatabaseService,
    private readonly signer: CommandSigner,
  ) {}

  /**
   * Creates the command and its audit entry in one transaction. With an idempotency key already
   * used, returns that command instead (`replayed`), or `key_reused` if the request differs.
   */
  async create(input: NewCommand): Promise<CreateOutcome> {
    const { tenantId, deviceId, userId, request, idempotencyKey, now, expiresAt } = input;
    return this.database.withTenant(tenantId, async (tx) => {
      // Under RLS, another tenant's device isn't found either: 404, never a hint that it exists.
      // The composite foreign key would refuse it anyway; this turns that into a clear answer.
      const [device] = await tx
        .select({ id: devices.id })
        .from(devices)
        .where(eq(devices.id, deviceId));
      if (device === undefined) return { outcome: 'device_not_found' };

      // ON CONFLICT, not check-then-insert: two simultaneous retries with the same key would both
      // pass a check. The loser waits for the winner to commit, then inserts nothing.
      const [created] = await tx
        .insert(commands)
        .values({
          tenantId,
          deviceId,
          requestedBy: userId,
          ...request,
          idempotencyKey,
          createdAt: now,
          expiresAt,
        })
        .onConflictDoNothing({
          target: [commands.tenantId, commands.idempotencyKey],
          where: sql`${commands.idempotencyKey} IS NOT NULL`,
        })
        .returning({ id: commands.id });

      if (created === undefined) {
        const [existing] = await this.select(tx, eq(commands.idempotencyKey, idempotencyKey ?? ''));
        if (existing === undefined) throw new Error('Idempotency conflict without a command');
        const same =
          existing.deviceId === deviceId &&
          existing.shell === request.shell &&
          existing.script === request.script &&
          existing.timeoutSeconds === request.timeoutSeconds;
        // A replay creates nothing, so it adds no audit entry: nothing new happened.
        return same ? { outcome: 'replayed', command: existing } : { outcome: 'key_reused' };
      }

      // Signed here, in the creating transaction: the payload needs the id Postgres just made,
      // and no other transaction ever sees the command without its signature.
      const signed = this.signer.sign({
        commandId: created.id,
        tenantId,
        deviceId,
        ...request,
        issuedAt: now.toISOString(),
        expiresAt: expiresAt.toISOString(),
      });
      await tx
        .update(commands)
        .set({
          signedPayload: signed.payload,
          signature: signed.signature,
          signingKeyId: signed.keyId,
        })
        .where(eq(commands.id, created.id));

      await appendAuditEntry(tx, {
        tenantId,
        action: 'command.created',
        actorUserId: userId,
        targetId: created.id,
        // The script itself: the entry must say what ran even if the command row changes later.
        details: { deviceId, ...request, signingKeyId: signed.keyId },
        at: now,
      });
      const [command] = await this.select(tx, eq(commands.id, created.id));
      if (command === undefined) throw new Error('Created command not found');
      return { outcome: 'created', command };
    });
  }

  /** The device's commands, newest first; undefined when the tenant has no such device. */
  async listForDevice(tenantId: string, deviceId: string, limit: number) {
    return this.database.withTenant(tenantId, async (tx) => {
      const [device] = await tx
        .select({ id: devices.id })
        .from(devices)
        .where(eq(devices.id, deviceId));
      if (device === undefined) return undefined;
      return this.select(tx, eq(commands.deviceId, deviceId))
        .orderBy(desc(commands.createdAt), desc(commands.id))
        .limit(limit);
    });
  }

  private select(tx: Transaction, where: SQL | undefined) {
    return tx
      .select({
        id: commands.id,
        deviceId: commands.deviceId,
        shell: commands.shell,
        script: commands.script,
        timeoutSeconds: commands.timeoutSeconds,
        status: commands.status,
        requestedBy: users.email,
        createdAt: commands.createdAt,
        expiresAt: commands.expiresAt,
      })
      .from(commands)
      .innerJoin(users, eq(users.id, commands.requestedBy))
      .where(where)
      .$dynamic();
  }
}
