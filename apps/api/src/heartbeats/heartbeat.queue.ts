import { Injectable } from '@nestjs/common';
import { DomainError } from '../http/domain-error.js';
import { RedisService } from '../redis/redis.service.js';
import type { Heartbeat } from './heartbeat.schema.js';

export const HEARTBEAT_STREAM = 'heartbeats';

/** What the ingestion worker reads from the stream. */
export interface HeartbeatMessage extends Heartbeat {
  tenantId: string;
  deviceId: string;
  /** Set here, once: redelivery must keep the same time, or the metric would be stored twice. */
  receivedAt: string;
}

export class HeartbeatQueueUnavailableError extends DomainError {
  readonly kind = 'unavailable';

  constructor(cause: unknown) {
    super('Heartbeats cannot be accepted right now', { cause });
  }
}

@Injectable()
export class HeartbeatQueue {
  constructor(private readonly redis: RedisService) {}

  /**
   * Resolves only once Redis has stored the message. The stream has no MAXLEN on purpose: that
   * would silently drop the oldest heartbeats if the worker falls behind. Instead Redis refuses
   * writes when its memory is full, and the agent is told to retry.
   */
  async enqueue(message: HeartbeatMessage): Promise<void> {
    try {
      await this.redis.appendToStream(HEARTBEAT_STREAM, { data: JSON.stringify(message) });
    } catch (error) {
      throw new HeartbeatQueueUnavailableError(error);
    }
  }
}
