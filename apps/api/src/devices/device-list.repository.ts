import { Injectable } from '@nestjs/common';
import { and, asc, desc, eq, sql } from 'drizzle-orm';
import { DatabaseService } from '../database/database.service.js';
import { devices, metrics } from '../database/schema.js';

@Injectable()
export class DeviceListRepository {
  constructor(private readonly database: DatabaseService) {}

  /** The tenant's devices by hostname, each with its newest metrics row (or null). */
  async list(tenantId: string, limit: number) {
    return this.database.withTenant(tenantId, (tx) => {
      // LATERAL runs this once per device: "newest row of this device" is one backward step on the
      // (device_id, received_at) primary key, instead of scanning the whole hypertable.
      const latest = tx
        .select({
          receivedAt: metrics.receivedAt,
          cpuPercent: metrics.cpuPercent,
          memoryUsedBytes: metrics.memoryUsedBytes,
          memoryTotalBytes: metrics.memoryTotalBytes,
          diskUsedBytes: metrics.diskUsedBytes,
          diskTotalBytes: metrics.diskTotalBytes,
        })
        .from(metrics)
        .where(and(eq(metrics.deviceId, devices.id), eq(metrics.tenantId, devices.tenantId)))
        .orderBy(desc(metrics.receivedAt))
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
