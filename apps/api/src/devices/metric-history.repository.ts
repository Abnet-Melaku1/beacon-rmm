import type { MetricRange } from '@beacon/shared';
import { Injectable } from '@nestjs/common';
import { and, asc, eq, gte } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service.js';
import { devices, tenantMetrics1h, tenantMetrics1m } from '../database/schema.js';

const HOUR_MS = 3_600_000;

/**
 * Which rollup serves each range: about 60 to 1,440 points, enough for a chart, never the raw
 * rows (8,640 per device per day). One-minute buckets are kept 30 days, one-hour buckets a year.
 */
export const RANGE_SOURCES = {
  '1h': { resolution: '1m', durationMs: HOUR_MS },
  '6h': { resolution: '1m', durationMs: 6 * HOUR_MS },
  '24h': { resolution: '1m', durationMs: 24 * HOUR_MS },
  '7d': { resolution: '1h', durationMs: 7 * 24 * HOUR_MS },
  '30d': { resolution: '1h', durationMs: 30 * 24 * HOUR_MS },
} as const satisfies Record<MetricRange, { resolution: '1m' | '1h'; durationMs: number }>;

@Injectable()
export class MetricHistoryRepository {
  constructor(private readonly database: DatabaseService) {}

  /** The device's buckets since `since`, oldest first; undefined if the tenant has no such device. */
  async history(tenantId: string, deviceId: string, resolution: '1m' | '1h', since: Date) {
    const rollup = resolution === '1m' ? tenantMetrics1m : tenantMetrics1h;
    return this.database.withTenant(tenantId, async (tx) => {
      // Asked first, so "no such device" (404) differs from "no data in this range" (empty).
      const [device] = await tx
        .select({ id: devices.id })
        .from(devices)
        .where(eq(devices.id, deviceId));
      if (device === undefined) return undefined;

      return tx
        .select({
          bucket: rollup.bucket,
          cpuAvg: rollup.cpuAvg,
          cpuMax: rollup.cpuMax,
          memoryUsedAvg: rollup.memoryUsedAvg,
          memoryTotalMax: rollup.memoryTotalMax,
          diskUsedAvg: rollup.diskUsedAvg,
          diskTotalMax: rollup.diskTotalMax,
        })
        .from(rollup)
        .where(and(eq(rollup.deviceId, deviceId), gte(rollup.bucket, since)))
        .orderBy(asc(rollup.bucket));
    });
  }
}
