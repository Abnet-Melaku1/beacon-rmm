import { Injectable } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { metrics } from '../database/schema.js';
import type { HeartbeatMessage } from '../heartbeats/heartbeat-message.js';

@Injectable()
export class MetricsRepository {
  constructor(private readonly database: DatabaseService) {}

  /**
   * Idempotent: a heartbeat already stored (same device and time) is skipped, not duplicated.
   * As the system, because one batch holds many tenants. The composite foreign key still stops a
   * row that pairs a tenant with another tenant's device.
   */
  async insert(heartbeats: HeartbeatMessage[]): Promise<void> {
    if (heartbeats.length === 0) return;
    await this.database.asSystem((tx) =>
      tx
        .insert(metrics)
        .values(
          heartbeats.map((heartbeat) => ({
            tenantId: heartbeat.tenantId,
            deviceId: heartbeat.deviceId,
            receivedAt: new Date(heartbeat.receivedAt),
            cpuPercent: heartbeat.cpuPercent,
            memoryUsedBytes: heartbeat.memory.usedBytes,
            memoryTotalBytes: heartbeat.memory.totalBytes,
            diskUsedBytes: heartbeat.disk.usedBytes,
            diskTotalBytes: heartbeat.disk.totalBytes,
          })),
        )
        .onConflictDoNothing(),
    );
  }
}

/**
 * Postgres classes 22 (data exception) and 23 (constraint violation) mean "this row can never be
 * stored", so retrying is pointless. Anything else, such as a lost connection, may pass next time.
 */
export function isRejectedRow(error: unknown): boolean {
  for (let current = error; current instanceof Error; current = current.cause) {
    if ('code' in current && typeof current.code === 'string' && /^2[23]/.test(current.code)) {
      return true;
    }
  }
  return false;
}
