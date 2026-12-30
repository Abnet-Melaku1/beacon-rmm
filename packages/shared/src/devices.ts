import { z } from 'zod';
import { isoDate } from './iso-date.js';

export const DEVICE_OPERATING_SYSTEMS = ['windows', 'linux', 'darwin'] as const;
export type DeviceOperatingSystem = (typeof DEVICE_OPERATING_SYSTEMS)[number];

export const deviceMetricsSchema = z.object({
  receivedAt: isoDate,
  cpuPercent: z.number().min(0).max(100),
  memoryUsedBytes: z.number().int().nonnegative(),
  memoryTotalBytes: z.number().int().nonnegative(),
  diskUsedBytes: z.number().int().nonnegative(),
  diskTotalBytes: z.number().int().nonnegative(),
});

export const deviceSummarySchema = z.object({
  id: z.uuid(),
  hostname: z.string(),
  os: z.enum(DEVICE_OPERATING_SYSTEMS),
  enrolledAt: isoDate,
  isOnline: z.boolean(),
  /** Null when the device has never sent a heartbeat. */
  lastSeenAt: isoDate.nullable(),
  /** Null until the worker has stored the device's first heartbeat. */
  latestMetrics: deviceMetricsSchema.nullable(),
});

export const deviceListSchema = z.object({
  devices: z.array(deviceSummarySchema),
  /** True when the tenant has more devices than one response returns. */
  truncated: z.boolean(),
  /**
   * In how many ms the first online device turns offline if it sends nothing more; null when none
   * is online. Going silent sends no event, so the dashboard refetches at that moment. Relative,
   * so a wrong clock in the browser doesn't matter.
   */
  statusChangesInMs: z.number().int().nonnegative().nullable(),
});

/** What the API sends: dates as strings. */
export type DeviceListResponse = z.input<typeof deviceListSchema>;
/** What the dashboard works with after parsing: dates as Date objects. */
export type DeviceList = z.output<typeof deviceListSchema>;
export type DeviceSummary = z.output<typeof deviceSummarySchema>;

/** Chart ranges. Up to a day reads one-minute buckets, longer ranges one-hour buckets. */
export const METRIC_RANGES = ['1h', '6h', '24h', '7d', '30d'] as const;
export type MetricRange = (typeof METRIC_RANGES)[number];

export const metricHistoryQuerySchema = z.object({
  range: z.enum(METRIC_RANGES).default('1h'),
});
export type MetricHistoryQuery = z.infer<typeof metricHistoryQuerySchema>;

/** Percentages are null when the total was 0, i.e. unknown. */
export const metricPointSchema = z.object({
  /** Start of the bucket. */
  at: isoDate,
  cpuAvg: z.number(),
  cpuMax: z.number(),
  memoryPercent: z.number().nullable(),
  diskPercent: z.number().nullable(),
});

export const metricHistorySchema = z.object({
  range: z.enum(METRIC_RANGES),
  resolution: z.enum(['1m', '1h']),
  /** Oldest first. Buckets without heartbeats are absent, not zero: the device was silent. */
  points: z.array(metricPointSchema),
});

export type MetricHistoryResponse = z.input<typeof metricHistorySchema>;
export type MetricHistory = z.output<typeof metricHistorySchema>;
export type MetricPoint = z.output<typeof metricPointSchema>;
