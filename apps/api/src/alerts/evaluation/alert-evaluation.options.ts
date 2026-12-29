export interface AlertEvaluationOptions {
  /** Time between disk evaluations; the first one runs after one interval. */
  diskIntervalMs: number;
  /** Metrics older than this are ignored, so a long-silent device doesn't alert on old numbers. */
  maxMetricAgeMs: number;
  /** Time between offline sweeps. In the worst case it adds to the rule's threshold. */
  offlineIntervalMs: number;
}

export const ALERT_EVALUATION_OPTIONS = Symbol('ALERT_EVALUATION_OPTIONS');

export const defaultAlertEvaluationOptions = (): AlertEvaluationOptions => ({
  // Disk usage changes over minutes, so 15 s adds little delay and costs one query per tick.
  diskIntervalMs: 15_000,
  maxMetricAgeMs: 5 * 60_000,
  // Offline is the alert people wait for, and a sweep is one cheap Redis read per tenant.
  offlineIntervalMs: 5_000,
});
