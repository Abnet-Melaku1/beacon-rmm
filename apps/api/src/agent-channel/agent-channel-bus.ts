import { randomUUID } from 'node:crypto';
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
import { createRedisClient, RedisService } from '../redis/redis.service.js';

/**
 * One channel for every API instance. Commands are issued by people, a few a minute, so sending
 * every hint to every instance costs nothing, and no instance has to know which one holds which
 * device: each checks its own registry.
 */
export const AGENT_CHANNEL_BUS = 'agent-channel';

const busMessageSchema = z.discriminatedUnion('kind', [
  // A command was committed for the device: whoever holds its socket delivers it.
  z.object({ kind: z.literal('command'), tenantId: z.uuid(), deviceId: z.uuid() }),
  // The device just connected to `instanceId`: any other instance holding a socket for it holds a
  // stale one, and closes it, so only one instance can ever send the device its commands.
  z.object({
    kind: z.literal('connected'),
    tenantId: z.uuid(),
    deviceId: z.uuid(),
    instanceId: z.uuid(),
  }),
]);
type BusMessage = z.infer<typeof busMessageSchema>;

export interface BusHandlers {
  commandCreated(tenantId: string, deviceId: string): void;
  connectedElsewhere(tenantId: string, deviceId: string): void;
  /** Redis came back: hints published meanwhile are lost, so look for work now. */
  reconnected(): void;
}

@Injectable()
export class AgentChannelBus implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(AgentChannelBus.name);
  readonly instanceId = randomUUID();
  // Its own connection: one in subscribe mode can't run other commands.
  private readonly subscriber: ReturnType<typeof createRedisClient>;
  private handlers: BusHandlers | undefined;
  private hasBeenReady = false;

  constructor(
    @Inject(ENV) env: Env,
    private readonly redis: RedisService,
  ) {
    this.subscriber = createRedisClient(env.REDIS_URL);
    this.subscriber.on('error', (error: unknown) => {
      this.logger.error({ err: error }, 'Redis subscriber connection failed');
    });
    this.subscriber.on('ready', () => {
      if (this.hasBeenReady) this.handlers?.reconnected();
      this.hasBeenReady = true;
    });
  }

  /** Set by CommandDelivery, the only listener. */
  listen(handlers: BusHandlers): void {
    this.handlers = handlers;
  }

  onModuleInit(): void {
    this.subscriber
      .connect()
      .then(() =>
        this.subscriber.subscribe(AGENT_CHANNEL_BUS, (raw) => {
          this.receive(raw);
        }),
      )
      .catch((error: unknown) => {
        // The sweep still delivers, just later; the client keeps reconnecting by itself.
        this.logger.error({ err: error }, 'Could not subscribe to the agent channel bus');
      });
  }

  onApplicationShutdown(): void {
    this.subscriber.destroy();
  }

  /** Call after the command is committed. Never throws: the sweep delivers a lost hint later. */
  async commandCreated(tenantId: string, deviceId: string): Promise<void> {
    await this.publish({ kind: 'command', tenantId, deviceId });
  }

  async announceConnected(tenantId: string, deviceId: string): Promise<void> {
    await this.publish({ kind: 'connected', tenantId, deviceId, instanceId: this.instanceId });
  }

  private async publish(message: BusMessage): Promise<void> {
    try {
      await this.redis.publish(AGENT_CHANNEL_BUS, JSON.stringify(message));
    } catch (error) {
      this.logger.warn({ err: error, kind: message.kind }, 'Could not publish to the agent bus');
    }
  }

  private receive(raw: string): void {
    let message: BusMessage;
    try {
      message = busMessageSchema.parse(JSON.parse(raw));
    } catch {
      this.logger.warn('Ignoring an invalid agent bus message');
      return;
    }
    if (message.kind === 'command') {
      this.handlers?.commandCreated(message.tenantId, message.deviceId);
    } else if (message.instanceId !== this.instanceId) {
      this.handlers?.connectedElsewhere(message.tenantId, message.deviceId);
    }
  }
}
