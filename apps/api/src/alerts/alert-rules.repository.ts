import type { AlertRuleKind, PutAlertRuleRequest } from '@beacon/shared';
import { Injectable } from '@nestjs/common';
import { asc, sql } from 'drizzle-orm';
import { appendAuditEntry } from '../audit/audit-log.repository.js';
import { DatabaseService } from '../database/database.service.js';
import { alertRules } from '../database/schema.js';

const ruleColumns = {
  kind: alertRules.kind,
  threshold: alertRules.threshold,
  enabled: alertRules.enabled,
  updatedAt: alertRules.updatedAt,
};

@Injectable()
export class AlertRulesRepository {
  constructor(private readonly database: DatabaseService) {}

  async list(tenantId: string) {
    return this.database.withTenant(tenantId, (tx) =>
      tx.select(ruleColumns).from(alertRules).orderBy(asc(alertRules.kind)),
    );
  }

  /**
   * Creates the tenant's rule of this kind, or replaces it: PUT twice gives the same result. Each
   * PUT is audited, a repeat too: it is still an admin deciding what pages people.
   */
  async put(
    tenantId: string,
    kind: AlertRuleKind,
    rule: PutAlertRuleRequest,
    { userId, now }: { userId: string; now: Date },
  ) {
    return this.database.withTenant(tenantId, async (tx) => {
      const [saved] = await tx
        .insert(alertRules)
        .values({ tenantId, kind, ...rule })
        .onConflictDoUpdate({
          target: [alertRules.tenantId, alertRules.kind],
          set: { ...rule, updatedAt: sql`now()` },
        })
        .returning({ id: alertRules.id, ...ruleColumns });
      // An upsert always returns its row; this only satisfies the type.
      if (saved === undefined) throw new Error('Upsert returned no row');
      await appendAuditEntry(tx, {
        tenantId,
        action: 'alert_rule.changed',
        actorUserId: userId,
        targetId: saved.id,
        details: { kind, ...rule },
        at: now,
      });
      return saved;
    });
  }
}
