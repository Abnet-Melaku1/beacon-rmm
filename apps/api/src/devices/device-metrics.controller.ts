import {
  type MetricHistoryQuery,
  metricHistoryQuerySchema,
  type MetricHistoryResponse,
} from '@beacon/shared';
import { Controller, Get, Inject, Param, Query, UseGuards } from '@nestjs/common';
import { z } from 'zod';
import type { UserIdentity } from '../auth/access-token.service.js';
import { CurrentUser, UserAuthGuard } from '../auth/user-auth.guard.js';
import { DomainError } from '../http/domain-error.js';
import { CLOCK, type Clock } from '../time/clock.js';
import { MetricHistoryRepository, RANGE_SOURCES } from './metric-history.repository.js';

export class DeviceNotFoundError extends DomainError {
  readonly kind = 'not_found';

  constructor() {
    super('No such device');
  }
}

/** Used part of a total, in percent; null when the total is 0 (unknown). */
const percentOf = (used: number, total: number): number | null =>
  total > 0 ? (used / total) * 100 : null;

@Controller('v1/devices/:id/metrics')
@UseGuards(UserAuthGuard)
export class DeviceMetricsController {
  constructor(
    private readonly history: MetricHistoryRepository,
    @Inject(CLOCK) private readonly clock: Clock,
  ) {}

  /** Chart data for one device, read from the rollups, never from raw rows. */
  @Get()
  async get(
    @CurrentUser() user: UserIdentity,
    @Param('id', { schema: z.uuid() }) deviceId: string,
    @Query({ schema: metricHistoryQuerySchema }) { range }: MetricHistoryQuery,
  ): Promise<MetricHistoryResponse> {
    const { resolution, durationMs } = RANGE_SOURCES[range];
    const since = new Date(this.clock.now().getTime() - durationMs);
    const buckets = await this.history.history(user.tenantId, deviceId, resolution, since);
    if (buckets === undefined) throw new DeviceNotFoundError();

    return {
      range,
      resolution,
      points: buckets.map((bucket) => ({
        at: bucket.bucket.toISOString(),
        cpuAvg: bucket.cpuAvg,
        cpuMax: bucket.cpuMax,
        memoryPercent: percentOf(bucket.memoryUsedAvg, bucket.memoryTotalMax),
        diskPercent: percentOf(bucket.diskUsedAvg, bucket.diskTotalMax),
      })),
    };
  }
}
