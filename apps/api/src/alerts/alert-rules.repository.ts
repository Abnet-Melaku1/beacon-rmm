import type { AlertRuleKind, PutAlertRuleRequest } from '@beacon/shared';
import { Injectable } from '@nestjs/common';
import { asc, sql } from 'drizzle-orm';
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

  /** Creates the tenant's rule of this kind, or replaces it: PUT twice gives the same result. */
  async put(tenantId: string, kind: AlertRuleKind, rule: PutAlertRuleRequest) {
    const [saved] = await this.database.withTenant(tenantId, (tx) =>
      tx
        .insert(alertRules)
        .values({ tenantId, kind, ...rule })
        .onConflictDoUpdate({
          target: [alertRules.tenantId, alertRules.kind],
          set: { ...rule, updatedAt: sql`now()` },
        })
        .returning(ruleColumns),
    );
    // An upsert always returns its row; this only satisfies the type.
    if (saved === undefined) throw new Error('Upsert returned no row');
    return saved;
  }
}
