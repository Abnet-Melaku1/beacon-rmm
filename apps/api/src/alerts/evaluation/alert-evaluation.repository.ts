import { Injectable } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { DatabaseService } from '../../database/database.service.js';

// A type, not an interface: execute<T> needs T to fit Record<string, unknown>, and only type
// aliases get an implicit index signature.
export type OpenedAlert = {
  id: string;
  tenantId: string;
  deviceId: string;
  observedValue: number;
};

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
}
