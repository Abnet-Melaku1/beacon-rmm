import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { createClient } from 'redis';
import { ENV } from '../config/config.module.js';
import type { Env } from '../config/env.js';

const CONNECT_TIMEOUT_MS = 2_000;
export const COMMAND_TIMEOUT_MS = 2_000;

/** `commandTimeoutMs` must be longer than any BLOCK used on the client. */
export function createRedisClient(url: string, commandTimeoutMs = COMMAND_TIMEOUT_MS) {
  return createClient({
    url,
    socket: { connectTimeout: CONNECT_TIMEOUT_MS },
    // Without rejectInFlight the timeout ignores commands already sent, so a hung Redis would block
    // callers forever. A timed-out write may still have been applied.
    commandOptions: { timeout: commandTimeoutMs, rejectInFlight: true },
    // While disconnected, fail commands immediately instead of buffering them in memory.
    disableOfflineQueue: true,
  });
}

@Injectable()
export class RedisService implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(RedisService.name);
  private readonly client: ReturnType<typeof createRedisClient>;

  constructor(@Inject(ENV) env: Env) {
    this.client = createRedisClient(env.REDIS_URL);
    // Without a listener Node would exit on a dropped connection; the client reconnects by itself.
    this.client.on('error', (error: unknown) => {
      this.logger.error({ err: error }, 'Redis connection failed');
    });
  }

  // Not awaited: the API must start (and report "not ready") even while Redis is down.
  onModuleInit(): void {
    this.client.connect().catch((error: unknown) => {
      this.logger.error({ err: error }, 'Redis connection abandoned');
    });
  }

  async ping(): Promise<void> {
    await this.client.ping();
  }

  /**
   * Commands queued on it run together with EXEC. If Redis refuses one while queueing (e.g. out of
   * memory), none run. A command failing while running (e.g. wrong key type) does NOT undo the others.
   */
  transaction() {
    return this.client.multi();
  }

  /** The score of each member, or null where the member doesn't exist. */
  scoresOf(key: string, members: string[]): Promise<(number | null)[]> {
    return this.client.zmScore(key, members);
  }

  /** Members whose score is below `maxExclusive`, with their scores. */
  membersScoredBelow(
    key: string,
    maxExclusive: number,
  ): Promise<{ value: string; score: number }[]> {
    return this.client.zRangeWithScores(key, '-inf', `(${String(maxExclusive)}`, { BY: 'SCORE' });
  }

  /** Returns how many subscribers received it (on this Redis); 0 is normal when nobody listens. */
  publish(channel: string, message: string): Promise<number> {
    return this.client.publish(channel, message);
  }

  onApplicationShutdown(): void {
    this.client.destroy();
  }
}
