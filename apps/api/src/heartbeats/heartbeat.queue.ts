import { Injectable } from '@nestjs/common';
import { DomainError } from '../http/domain-error.js';
import { presenceKey } from '../presence/presence.js';
import { RedisService } from '../redis/redis.service.js';
import {
  HEARTBEAT_MESSAGE_FIELD,
  HEARTBEAT_STREAM,
  type HeartbeatMessage,
} from './heartbeat-message.js';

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
   * Queues the heartbeat and records that the device was seen. Resolves only once Redis has stored both. The stream has no MAXLEN on purpose: that
   * would silently drop the oldest heartbeats if the worker falls behind. Instead Redis refuses
   * writes when its memory is full, and the agent is told to retry.
   */
  async enqueue(message: HeartbeatMessage): Promise<void> {
    try {
      // One transaction, so that when Redis is full neither is stored: a device must not show as
      // online while its heartbeat was refused.
      await this.redis
        .transaction()
        .xAdd(HEARTBEAT_STREAM, '*', { [HEARTBEAT_MESSAGE_FIELD]: JSON.stringify(message) })
        .zAdd(presenceKey(message.tenantId), {
          value: message.deviceId,
          score: Date.parse(message.receivedAt),
        })
        .exec();
    } catch (error) {
      throw new HeartbeatQueueUnavailableError(error);
    }
  }
}
