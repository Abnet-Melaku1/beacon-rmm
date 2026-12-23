import { z } from 'zod';

export const DEVICE_OPERATING_SYSTEMS = ['windows', 'linux', 'darwin'] as const;
export type DeviceOperatingSystem = (typeof DEVICE_OPERATING_SYSTEMS)[number];

// JSON has no date type: dates travel as ISO 8601 strings and become Date objects when parsed.
const isoDate = z.iso.datetime({ offset: true }).transform((value) => new Date(value));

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
});

/** What the API sends: dates as strings. */
export type DeviceListResponse = z.input<typeof deviceListSchema>;
/** What the dashboard works with after parsing: dates as Date objects. */
export type DeviceList = z.output<typeof deviceListSchema>;
export type DeviceSummary = z.output<typeof deviceSummarySchema>;
