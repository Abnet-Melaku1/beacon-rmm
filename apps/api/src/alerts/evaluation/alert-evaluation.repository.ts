import { Injectable } from '@nestjs/common';
import { and, asc, eq, sql } from 'drizzle-orm';
import { DatabaseService } from '../../database/database.service.js';
import { alertRules } from '../../database/schema.js';

// A type, not an interface: execute<T> needs T to fit Record<string, unknown>, and only type
// aliases get an implicit index signature.
export type OpenedAlert = {
  id: string;
  tenantId: string;
  deviceId: string;
  observedValue: number;
};

export interface OfflineRule {
  id: string;
  tenantId: string;
  thresholdSeconds: number;
}

export interface SilentDevice {
  deviceId: string;
  secondsSilent: number;
}

@Injectable()
export class AlertEvaluationRepository {
  constructor(private readonly database: DatabaseService) {}

  /**
   * Opens a disk alert for every device whose newest metrics, received since `freshSince`, are
   * above its tenant's enabled disk rule. Returns only the alerts opened by this call: a device
   * that already has an active alert for the rule is skipped by the partial unique index.
   *
   * As the system: one statement covers every tenant, and the joins keep each rule to its own
   * tenant's devices.
   */
  async openDiskAlerts(now: Date, freshSince: Date): Promise<OpenedAlert[]> {
    const result = await this.database.asSystem((tx) =>
      tx.execute<OpenedAlert>(sql`
        INSERT INTO alerts (tenant_id, rule_id, device_id, observed_value, opened_at)
        SELECT rule.tenant_id, rule.id, device.id, latest.disk_percent, ${now}
        FROM alert_rules rule
        JOIN devices device ON device.tenant_id = rule.tenant_id
        -- One backward index step per device. The time bound also lets Timescale skip old chunks,
        -- and keeps a device that went silent days ago from alerting on stale numbers.
        CROSS JOIN LATERAL (
          SELECT 100.0 * m.disk_used_bytes / NULLIF(m.disk_total_bytes, 0) AS disk_percent
          FROM metrics m
          WHERE m.device_id = device.id
            AND m.tenant_id = device.tenant_id
            AND m.received_at >= ${freshSince}
          ORDER BY m.received_at DESC
          LIMIT 1
        ) latest
        WHERE rule.kind = 'disk_usage'
          AND rule.enabled
          -- NULL (a disk of size 0) is never above the threshold.
          AND latest.disk_percent > rule.threshold
        ON CONFLICT (rule_id, device_id) WHERE status <> 'resolved' DO NOTHING
        RETURNING id, tenant_id AS "tenantId", device_id AS "deviceId",
          observed_value AS "observedValue"
      `),
    );
    return result.rows;
  }

  /** As the system: the sweep needs every tenant's rule to know which presence sets to read. */
  async enabledOfflineRules(): Promise<OfflineRule[]> {
    return this.database.asSystem((tx) =>
      tx
        .select({
          id: alertRules.id,
          tenantId: alertRules.tenantId,
          thresholdSeconds: alertRules.threshold,
        })
        .from(alertRules)
        .where(and(eq(alertRules.kind, 'device_offline'), eq(alertRules.enabled, true)))
        // A stable order makes the sweep's logs comparable between runs.
        .orderBy(asc(alertRules.tenantId)),
    );
  }

  /**
   * Opens an offline alert for each silent device that has none active for the rule. As the
   * tenant: the device ids come from Redis, and the join drops any that aren't this tenant's
   * devices (e.g. deleted), instead of failing the whole statement. Ids must be valid UUIDs.
   */
  async openOfflineAlerts(
    tenantId: string,
    ruleId: string,
    silent: SilentDevice[],
    now: Date,
  ): Promise<OpenedAlert[]> {
    if (silent.length === 0) return [];
    const result = await this.database.withTenant(tenantId, (tx) =>
      tx.execute<OpenedAlert>(sql`
        INSERT INTO alerts (tenant_id, rule_id, device_id, observed_value, opened_at)
        SELECT device.tenant_id, ${ruleId}, device.id, silent."secondsSilent", ${now}
        -- One JSON parameter instead of two parameters per device.
        FROM jsonb_to_recordset(${JSON.stringify(silent)}::jsonb)
          AS silent("deviceId" uuid, "secondsSilent" real)
        JOIN devices device ON device.id = silent."deviceId"
        ON CONFLICT (rule_id, device_id) WHERE status <> 'resolved' DO NOTHING
        RETURNING id, tenant_id AS "tenantId", device_id AS "deviceId",
          observed_value AS "observedValue"
      `),
    );
    return result.rows;
  }
}
