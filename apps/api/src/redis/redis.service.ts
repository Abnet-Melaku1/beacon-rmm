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

  async appendToStream(stream: string, message: Record<string, string>): Promise<void> {
    await this.client.xAdd(stream, '*', message);
  }

  onApplicationShutdown(): void {
    this.client.destroy();
  }
}
