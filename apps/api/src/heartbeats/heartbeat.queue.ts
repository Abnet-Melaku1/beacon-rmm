import { Injectable } from '@nestjs/common';
import { DomainError } from '../http/domain-error.js';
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
   * Resolves only once Redis has stored the message. The stream has no MAXLEN on purpose: that
   * would silently drop the oldest heartbeats if the worker falls behind. Instead Redis refuses
   * writes when its memory is full, and the agent is told to retry.
   */
  async enqueue(message: HeartbeatMessage): Promise<void> {
    try {
      await this.redis.appendToStream(HEARTBEAT_STREAM, {
        [HEARTBEAT_MESSAGE_FIELD]: JSON.stringify(message),
      });
    } catch (error) {
      throw new HeartbeatQueueUnavailableError(error);
    }
  }
}
