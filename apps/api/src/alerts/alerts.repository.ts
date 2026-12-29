import type { AlertListQuery } from '@beacon/shared';
import { Injectable } from '@nestjs/common';
import { and, desc, eq, ne, type SQL } from 'drizzle-orm';
import { alias } from 'drizzle-orm/pg-core';
import { DatabaseService, type Transaction } from '../database/database.service.js';
import { alertRules, alerts, devices, users } from '../database/schema.js';

const acknowledger = alias(users, 'acknowledger');
const resolver = alias(users, 'resolver');

/** Why a transition changed nothing. `unchanged` means it was already done: same answer again. */
export type TransitionOutcome = 'changed' | 'unchanged' | 'not_found' | 'already_resolved';

@Injectable()
export class AlertsRepository {
  constructor(private readonly database: DatabaseService) {}

  /** The tenant's alerts in one state, newest first. */
  async list(tenantId: string, state: AlertListQuery['state'], limit: number) {
    return this.database.withTenant(tenantId, (tx) =>
      this.select(
        tx,
        state === 'active' ? ne(alerts.status, 'resolved') : eq(alerts.status, 'resolved'),
      )
        // id breaks ties between alerts opened in the same sweep.
        .orderBy(desc(alerts.openedAt), desc(alerts.id))
        .limit(limit),
    );
  }

  /**
   * Open -> acknowledged, in one conditional UPDATE: if the worker resolves the alert at the same
   * moment, exactly one of the two wins and the other sees the result.
   */
  async acknowledge(tenantId: string, alertId: string, userId: string, now: Date) {
    return this.database.withTenant(tenantId, async (tx) => {
      const changed = await tx
        .update(alerts)
        .set({ status: 'acknowledged', acknowledgedAt: now, acknowledgedBy: userId })
        .where(and(eq(alerts.id, alertId), eq(alerts.status, 'open')))
        .returning({ id: alerts.id });
      return this.outcome(tx, alertId, changed.length > 0, (status) =>
        status === 'resolved' ? 'already_resolved' : 'unchanged',
      );
    });
  }

  /** Open or acknowledged -> resolved. Resolving a resolved alert again changes nothing. */
  async resolve(tenantId: string, alertId: string, userId: string, now: Date) {
    return this.database.withTenant(tenantId, async (tx) => {
      const changed = await tx
        .update(alerts)
        .set({ status: 'resolved', resolvedAt: now, resolvedBy: userId })
        .where(and(eq(alerts.id, alertId), ne(alerts.status, 'resolved')))
        .returning({ id: alerts.id });
      return this.outcome(tx, alertId, changed.length > 0, () => 'unchanged');
    });
  }

  /** Reads the alert after a transition, and says what happened to it. */
  private async outcome(
    tx: Transaction,
    alertId: string,
    changed: boolean,
    whenUnchanged: (status: string) => TransitionOutcome,
  ) {
    const [alert] = await this.select(tx, eq(alerts.id, alertId));
    if (alert === undefined) return { outcome: 'not_found' as const };
    return { outcome: changed ? ('changed' as const) : whenUnchanged(alert.status), alert };
  }

  private select(tx: Transaction, where: SQL | undefined) {
    return tx
      .select({
        id: alerts.id,
        kind: alertRules.kind,
        status: alerts.status,
        device: { id: devices.id, hostname: devices.hostname },
        observedValue: alerts.observedValue,
        openedAt: alerts.openedAt,
        acknowledgedAt: alerts.acknowledgedAt,
        acknowledgedBy: acknowledger.email,
        resolvedAt: alerts.resolvedAt,
        resolvedBy: resolver.email,
      })
      .from(alerts)
      .innerJoin(alertRules, eq(alertRules.id, alerts.ruleId))
      .innerJoin(devices, eq(devices.id, alerts.deviceId))
      .leftJoin(acknowledger, eq(acknowledger.id, alerts.acknowledgedBy))
      .leftJoin(resolver, eq(resolver.id, alerts.resolvedBy))
      .where(where)
      .$dynamic();
  }
}
