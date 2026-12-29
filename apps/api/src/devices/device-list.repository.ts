import { Injectable } from '@nestjs/common';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service.js';
import { devices, tenantMetrics } from '../database/schema.js';

@Injectable()
export class DeviceListRepository {
  constructor(private readonly database: DatabaseService) {}

  /** The tenant's devices by hostname, each with its newest metrics row (or null). */
  async list(tenantId: string, limit: number) {
    return this.database.withTenant(tenantId, (tx) => {
      // Through the tenant view: the app has no access to the metrics table itself.
      // LATERAL runs this once per device: "newest row of this device" is one backward step on the
      // (device_id, received_at) primary key, instead of scanning the whole hypertable.
      const latest = tx
        .select({
          receivedAt: tenantMetrics.receivedAt,
          cpuPercent: tenantMetrics.cpuPercent,
          memoryUsedBytes: tenantMetrics.memoryUsedBytes,
          memoryTotalBytes: tenantMetrics.memoryTotalBytes,
          diskUsedBytes: tenantMetrics.diskUsedBytes,
          diskTotalBytes: tenantMetrics.diskTotalBytes,
        })
        .from(tenantMetrics)
        .where(
          and(eq(tenantMetrics.deviceId, devices.id), eq(tenantMetrics.tenantId, devices.tenantId)),
        )
        .orderBy(desc(tenantMetrics.receivedAt))
        .limit(1)
        .as('latest');

      return (
        tx
          .select({
            id: devices.id,
            hostname: devices.hostname,
            os: devices.os,
            enrolledAt: devices.createdAt,
            latest: {
              receivedAt: latest.receivedAt,
              cpuPercent: latest.cpuPercent,
              memoryUsedBytes: latest.memoryUsedBytes,
              memoryTotalBytes: latest.memoryTotalBytes,
              diskUsedBytes: latest.diskUsedBytes,
              diskTotalBytes: latest.diskTotalBytes,
            },
          })
          .from(devices)
          .leftJoinLateral(latest, sql`true`)
          // No tenant WHERE: row-level security already limits both tables to the tenant.
          // id breaks ties between equal hostnames, so the order is stable between requests.
          .orderBy(asc(devices.hostname), asc(devices.id))
          .limit(limit)
      );
    });
  }
}
