export interface AlertEvaluationOptions {
  /** Time between evaluations; the first one runs after one interval. */
  intervalMs: number;
  /** Metrics older than this are ignored, so a long-silent device doesn't alert on old numbers. */
  maxMetricAgeMs: number;
}

export const ALERT_EVALUATION_OPTIONS = Symbol('ALERT_EVALUATION_OPTIONS');

export const defaultAlertEvaluationOptions = (): AlertEvaluationOptions => ({
  // Disk usage changes over minutes, so 15 s adds little delay and costs one query per tick.
  intervalMs: 15_000,
  maxMetricAgeMs: 5 * 60_000,
});
