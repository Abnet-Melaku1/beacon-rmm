import type { AuditAction } from '@beacon/shared';
import { Injectable } from '@nestjs/common';
import { desc, eq } from 'drizzle-orm';
import { DatabaseService, type Transaction } from '../database/database.service.js';
import { auditLog, users } from '../database/schema.js';

export interface AuditEntry {
  tenantId: string;
  action: AuditAction;
  /** Null when the system acted. */
  actorUserId: string | null;
  targetId: string;
  details: Record<string, unknown>;
  at: Date;
}

/**
 * Appends an entry inside the caller's transaction, so the action and its record commit or roll
 * back together: no command without an entry, no entry for a command that doesn't exist.
 */
export async function appendAuditEntry(tx: Transaction, entry: AuditEntry): Promise<void> {
  await tx.insert(auditLog).values(entry);
}

@Injectable()
export class AuditLogRepository {
  constructor(private readonly database: DatabaseService) {}

  /** The tenant's entries, newest first. */
  async list(tenantId: string, limit: number) {
    return this.database.withTenant(tenantId, (tx) =>
      tx
        .select({
          id: auditLog.id,
          action: auditLog.action,
          // A left join: the entry stays even if its user is gone (there is no foreign key).
          actor: users.email,
          targetId: auditLog.targetId,
          details: auditLog.details,
          at: auditLog.at,
        })
        .from(auditLog)
        .leftJoin(users, eq(users.id, auditLog.actorUserId))
        .orderBy(desc(auditLog.at), desc(auditLog.id))
        .limit(limit),
    );
  }
}
