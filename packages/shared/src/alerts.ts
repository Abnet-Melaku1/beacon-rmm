import { z } from 'zod';

/** `device_offline`: silent for longer than `threshold` seconds. `disk_usage`: above `threshold` %. */
export const ALERT_RULE_KINDS = ['device_offline', 'disk_usage'] as const;
export type AlertRuleKind = (typeof ALERT_RULE_KINDS)[number];

/**
 * Allowed thresholds per kind. Presence already calls a device offline after 30 s, so a shorter
 * silence could never be detected. The database enforces the same limits.
 */
export const ALERT_RULE_THRESHOLDS = {
  device_offline: { min: 30, max: 86_400 },
  disk_usage: { min: 1, max: 99 },
} as const satisfies Record<AlertRuleKind, { min: number; max: number }>;

export const ALERT_STATUSES = ['open', 'acknowledged', 'resolved'] as const;
export type AlertStatus = (typeof ALERT_STATUSES)[number];

export const alertRuleKindSchema = z.enum(ALERT_RULE_KINDS);

/** The threshold's range depends on the kind, which comes from the URL; see `thresholdSchema`. */
export const putAlertRuleRequestSchema = z.strictObject({
  threshold: z.int(),
  enabled: z.boolean(),
});
export type PutAlertRuleRequest = z.infer<typeof putAlertRuleRequestSchema>;

export const thresholdSchema = (kind: AlertRuleKind) =>
  z.int().min(ALERT_RULE_THRESHOLDS[kind].min).max(ALERT_RULE_THRESHOLDS[kind].max);

export const alertRuleSchema = z.object({
  kind: alertRuleKindSchema,
  threshold: z.int(),
  enabled: z.boolean(),
  updatedAt: z.iso.datetime({ offset: true }).transform((value) => new Date(value)),
});

/** Kinds without a row are simply absent: no rule, no alerts of that kind. */
export const alertRuleListSchema = z.object({ rules: z.array(alertRuleSchema) });

export type AlertRuleResponse = z.input<typeof alertRuleSchema>;
export type AlertRuleListResponse = z.input<typeof alertRuleListSchema>;
export type AlertRule = z.output<typeof alertRuleSchema>;
