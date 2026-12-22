import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { z } from 'zod';
import { ENV } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import { HEARTBEAT_STREAM } from '../heartbeats/heartbeat-message.js';
import { COMMAND_TIMEOUT_MS, createRedisClient } from '../redis/redis.service.js';
import { INGESTION_OPTIONS, type IngestionOptions } from './ingestion.options.js';

const CONSUMER_GROUP = 'ingestion';
const DEAD_LETTER_STREAM = `${HEARTBEAT_STREAM}:dead`;
// Kept for inspection, but bounded: dead letters must never fill up Redis.
const DEAD_LETTER_MAX_LENGTH = 10_000;

const readGroupReplySchema = z
  .array(
    z.object({
      messages: z.array(z.object({ id: z.string(), message: z.record(z.string(), z.string()) })),
    }),
  )
  .nullable();

export interface StreamEntry {
  id: string;
  fields: Record<string, string>;
}

/** The worker's side of the Redis stream: read, take over, acknowledge, set aside. */
@Injectable()
export class HeartbeatStream implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(HeartbeatStream.name);
  private readonly client: ReturnType<typeof createRedisClient>;

  constructor(
    @Inject(ENV) env: Env,
    @Inject(INGESTION_OPTIONS) private readonly options: IngestionOptions,
  ) {
    // Its own connection: a blocking read holds the connection until it returns.
    this.client = createRedisClient(env.REDIS_URL, options.blockMs + COMMAND_TIMEOUT_MS);
    this.client.on('error', (error: unknown) => {
      this.logger.error({ err: error }, 'Redis connection failed');
    });
  }

  // Unlike the API, the worker waits for Redis before starting: without it there is nothing to do.
  // The client keeps retrying, and logs each failed attempt.
  async onModuleInit(): Promise<void> {
    await this.client.connect();
  }

  async ensureConsumerGroup(): Promise<void> {
    try {
      // From the first entry ('0'), so heartbeats queued before the first worker started are kept.
      await this.client.xGroupCreate(HEARTBEAT_STREAM, CONSUMER_GROUP, '0', { MKSTREAM: true });
    } catch (error) {
      if (!(error instanceof Error && error.message.startsWith('BUSYGROUP'))) throw error;
    }
  }

  /** Messages this consumer received earlier but never acknowledged, e.g. before a failure. */
  readOwnPending(): Promise<StreamEntry[]> {
    return this.read('0');
  }

  /** Waits up to `blockMs` for messages no consumer has received yet. */
  readNew(): Promise<StreamEntry[]> {
    return this.read('>', this.options.blockMs);
  }

  /** Takes over messages left unacknowledged by a consumer that stopped. */
  async claimAbandoned(): Promise<StreamEntry[]> {
    const { messages } = await this.client.xAutoClaim(
      HEARTBEAT_STREAM,
      CONSUMER_GROUP,
      this.options.consumerName,
      this.options.claimIdleMs,
      '0-0',
      { COUNT: this.options.batchSize },
    );
    return messages.flatMap((entry) => (entry ? [{ id: entry.id, fields: entry.message }] : []));
  }

  /** Acknowledges and deletes in one step, so the stream doesn't grow forever. */
  async acknowledge(ids: string[]): Promise<void> {
    if (ids.length === 0) return;
    // ACKED: delete only once every consumer group has acknowledged it.
    await this.client.xAckDel(HEARTBEAT_STREAM, CONSUMER_GROUP, ids, 'ACKED');
  }

  /** Keeps a message that can never be stored, so it doesn't block or vanish. */
  async deadLetter(entry: StreamEntry, reason: string): Promise<void> {
    await this.client.xAdd(
      DEAD_LETTER_STREAM,
      '*',
      { ...entry.fields, reason, sourceId: entry.id },
      { TRIM: { strategy: 'MAXLEN', strategyModifier: '~', threshold: DEAD_LETTER_MAX_LENGTH } },
    );
  }

  onApplicationShutdown(): void {
    this.client.destroy();
  }

  private async read(id: '0' | '>', block?: number): Promise<StreamEntry[]> {
    const reply: unknown = await this.client.xReadGroup(
      CONSUMER_GROUP,
      this.options.consumerName,
      { key: HEARTBEAT_STREAM, id },
      { COUNT: this.options.batchSize, ...(block === undefined ? {} : { BLOCK: block }) },
    );
    // The client types part of this reply as `any`, so its shape is checked instead of assumed.
    const streams = readGroupReplySchema.parse(reply) ?? [];
    return (streams[0]?.messages ?? []).map((entry) => ({ id: entry.id, fields: entry.message }));
  }
}
