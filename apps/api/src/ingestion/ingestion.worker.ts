import {
  type BeforeApplicationShutdown,
  Inject,
  Injectable,
  Logger,
  type OnApplicationBootstrap,
} from '@nestjs/common';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  HEARTBEAT_MESSAGE_FIELD,
  type HeartbeatMessage,
  heartbeatMessageSchema,
} from '../heartbeats/heartbeat-message.js';
import { TenantEventPublisher } from '../events/tenant-events.js';
import { HeartbeatStream, type StreamEntry } from './heartbeat-stream.js';
import { INGESTION_OPTIONS, type IngestionOptions } from './ingestion.options.js';
import { isRejectedRow, MetricsRepository } from './metrics.repository.js';

interface ParsedEntry {
  entry: StreamEntry;
  heartbeat: HeartbeatMessage;
}

/**
 * Moves heartbeats from Redis to Postgres. Delivery is at least once: a message is acknowledged
 * only after its row is committed, and a crash in between leads to a harmless re-insert.
 */
@Injectable()
export class IngestionWorker implements OnApplicationBootstrap, BeforeApplicationShutdown {
  private readonly logger = new Logger(IngestionWorker.name);
  private readonly stopping = new AbortController();
  private loop: Promise<void> | undefined;

  constructor(
    private readonly stream: HeartbeatStream,
    private readonly metrics: MetricsRepository,
    private readonly events: TenantEventPublisher,
    @Inject(INGESTION_OPTIONS) private readonly options: IngestionOptions,
  ) {}

  onApplicationBootstrap(): void {
    this.loop = this.run();
  }

  // Before connections close: the batch in progress is finished and acknowledged first.
  async beforeApplicationShutdown(): Promise<void> {
    this.stopping.abort();
    await this.loop;
  }

  private async run(): Promise<void> {
    let isGroupReady = false;
    // Start with our own unacknowledged messages, e.g. from before a restart.
    let isReadingOwnPending = true;
    let failures = 0;

    while (!this.stopping.signal.aborted) {
      try {
        if (!isGroupReady) {
          await this.stream.ensureConsumerGroup();
          isGroupReady = true;
        }
        const entries: StreamEntry[] = isReadingOwnPending
          ? await this.stream.readOwnPending()
          : await this.readNext();
        await this.ingest(entries);
        // Keep going through our own backlog until it is empty, then switch to new messages.
        isReadingOwnPending &&= entries.length > 0;
        failures = 0;
      } catch (error) {
        failures++;
        isReadingOwnPending = true;
        this.logger.error({ err: error, failures }, 'Ingestion failed; will retry');
        await this.pause(failures);
      }
    }
  }

  private async readNext(): Promise<StreamEntry[]> {
    const abandoned = await this.stream.claimAbandoned();
    return abandoned.length > 0 ? abandoned : this.stream.readNew();
  }

  private async ingest(entries: StreamEntry[]): Promise<void> {
    if (entries.length === 0) return;
    const parsed: ParsedEntry[] = [];
    for (const entry of entries) {
      const heartbeat = parseHeartbeat(entry);
      if (heartbeat === undefined) await this.deadLetter(entry, 'invalid message');
      else parsed.push({ entry, heartbeat });
    }

    try {
      await this.metrics.insert(parsed.map(({ heartbeat }) => heartbeat));
    } catch (error) {
      if (!isRejectedRow(error)) throw error;
      // One bad row fails the whole batch. Find it, so the others still get stored.
      await this.insertOneByOne(parsed);
    }

    await this.stream.acknowledge(entries.map(({ id }) => id));
    this.logger.debug({ count: parsed.length }, 'Heartbeats stored');
    // One event per tenant per batch, not per heartbeat. A dead-lettered row still sends one: harmless.
    await this.events.publish(
      parsed.map(({ heartbeat }) => heartbeat.tenantId),
      'devices.changed',
    );
  }

  private async insertOneByOne(parsed: ParsedEntry[]): Promise<void> {
    for (const { entry, heartbeat } of parsed) {
      try {
        await this.metrics.insert([heartbeat]);
      } catch (error) {
        if (!isRejectedRow(error)) throw error;
        await this.deadLetter(entry, 'rejected by the database');
      }
    }
  }

  private async deadLetter(entry: StreamEntry, reason: string): Promise<void> {
    this.logger.warn({ messageId: entry.id, reason }, 'Heartbeat moved to the dead-letter stream');
    await this.stream.deadLetter(entry, reason);
  }

  /** Exponential backoff with jitter, cut short by shutdown. */
  private async pause(failures: number): Promise<void> {
    const ceiling = Math.min(
      this.options.retryMaxMs,
      this.options.retryBaseMs * 2 ** (failures - 1),
    );
    // Random spread, so many workers restarting together don't retry in lockstep.
    const delay = ceiling / 2 + Math.random() * (ceiling / 2);
    await sleep(delay, undefined, { signal: this.stopping.signal }).catch(() => undefined);
  }
}

function parseHeartbeat(entry: StreamEntry): HeartbeatMessage | undefined {
  try {
    const json: unknown = JSON.parse(entry.fields[HEARTBEAT_MESSAGE_FIELD] ?? '');
    const result = heartbeatMessageSchema.safeParse(json);
    return result.success ? result.data : undefined;
  } catch {
    return undefined;
  }
}
