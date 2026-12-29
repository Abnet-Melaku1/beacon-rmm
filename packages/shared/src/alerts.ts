import { z } from 'zod';
import { isoDate } from './iso-date.js';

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
  updatedAt: isoDate,
});

/** Kinds without a row are simply absent: no rule, no alerts of that kind. */
export const alertRuleListSchema = z.object({ rules: z.array(alertRuleSchema) });

export type AlertRuleResponse = z.input<typeof alertRuleSchema>;
export type AlertRuleListResponse = z.input<typeof alertRuleListSchema>;
export type AlertRule = z.output<typeof alertRuleSchema>;

/** `active` = open or acknowledged, i.e. not resolved yet. */
export const ALERT_LIST_STATES = ['active', 'resolved'] as const;

export const alertListQuerySchema = z.object({
  state: z.enum(ALERT_LIST_STATES).default('active'),
});
export type AlertListQuery = z.infer<typeof alertListQuerySchema>;

export const alertSchema = z.object({
  id: z.uuid(),
  kind: alertRuleKindSchema,
  status: z.enum(ALERT_STATUSES),
  device: z.object({ id: z.uuid(), hostname: z.string() }),
  /** Percent of disk used, or seconds of silence, when the alert opened. */
  observedValue: z.number(),
  openedAt: isoDate,
  acknowledgedAt: isoDate.nullable(),
  /** Email of the user who acknowledged it. */
  acknowledgedBy: z.string().nullable(),
  resolvedAt: isoDate.nullable(),
  /** Email of the user who resolved it; null when it resolved by itself or is still active. */
  resolvedBy: z.string().nullable(),
});

export const alertListSchema = z.object({
  alerts: z.array(alertSchema),
  /** True when there were more alerts than one response holds. */
  truncated: z.boolean(),
});

export type AlertResponse = z.input<typeof alertSchema>;
export type AlertListResponse = z.input<typeof alertListSchema>;
export type Alert = z.output<typeof alertSchema>;
