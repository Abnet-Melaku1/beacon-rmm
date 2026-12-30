import type { TenantEventType } from '@beacon/shared';
import { Injectable, Logger } from '@nestjs/common';
import { RedisService } from '../redis/redis.service.js';

/** One Redis Pub/Sub channel per tenant, so an API instance only hears tenants it has sockets for. */
export function tenantEventsChannel(tenantId: string): string {
  return `tenant-events:${tenantId}`;
}

/**
 * Tells dashboards that something changed. Pub/Sub delivers to whoever listens right now and keeps
 * nothing: fine for hints, since the dashboard refetches on (re)connect and polls slowly as a backup.
 */
@Injectable()
export class TenantEventPublisher {
  private readonly logger = new Logger(TenantEventPublisher.name);

  constructor(private readonly redis: RedisService) {}

  /**
   * Call it after the change is committed, so a dashboard that refetches on the event sees it.
   * Never throws: the change itself succeeded, and failing it over a lost hint would be wrong.
   */
  async publish(tenantIds: Iterable<string>, type: TenantEventType): Promise<void> {
    const message = JSON.stringify({ type });
    await Promise.all(
      [...new Set(tenantIds)].map(async (tenantId) => {
        try {
          await this.redis.publish(tenantEventsChannel(tenantId), message);
        } catch (error) {
          this.logger.warn({ err: error, tenantId, type }, 'Could not publish a live update');
        }
      }),
    );
  }
}
