import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { WebSocket } from 'ws';
import { CLOCK, type Clock } from '../time/clock.js';
import { AGENT_CLOSE, type AgentServerMessage } from './agent-channel.protocol.js';
import { AgentChannelBus } from './agent-channel-bus.js';
import { AGENT_CHANNEL_OPTIONS, type AgentChannelOptions } from './agent-channel.options.js';
import { type AgentConnection, AgentConnections } from './agent-connections.js';
import { CommandDeliveryRepository, type Envelope } from './command-delivery.repository.js';

/**
 * Sends signed commands to the agents connected to this instance. At least once: a command is
 * marked sent when it is written to the socket, and sent again after a reconnect until it has a
 * result; the agent recognises repeats by command id. Three triggers, because each can miss:
 * - the bus hint right after a command is created (fast, lost while Redis is down),
 * - the agent connecting (catches up on everything that waited),
 * - a sweep every few seconds (catches whatever the other two missed).
 */
@Injectable()
export class CommandDelivery implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(CommandDelivery.name);
  private sweepTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly repository: CommandDeliveryRepository,
    private readonly connections: AgentConnections,
    private readonly bus: AgentChannelBus,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(AGENT_CHANNEL_OPTIONS) private readonly options: AgentChannelOptions,
  ) {}

  onModuleInit(): void {
    this.bus.listen({
      commandCreated: (tenantId, deviceId) => {
        const connection = this.connections.get(tenantId, deviceId);
        if (connection !== undefined) void this.run(this.deliverPending(connection));
      },
      connectedElsewhere: (tenantId, deviceId) => {
        // Usually a socket that died without a close: the agent already lives elsewhere.
        this.connections
          .get(tenantId, deviceId)
          ?.socket.close(AGENT_CLOSE.replaced, 'Connected to another server');
      },
      reconnected: () => void this.run(this.sweep()),
    });
    this.sweepTimer = setInterval(() => {
      void this.run(this.sweep());
    }, this.options.commandSweepIntervalMs);
  }

  onApplicationShutdown(): void {
    clearInterval(this.sweepTimer);
  }

  /** A newly registered connection: what was left unfinished, then what waited. */
  async connected(connection: AgentConnection): Promise<void> {
    const { tenantId, id: deviceId } = connection.device;
    await this.bus.announceConnected(tenantId, deviceId);
    const now = this.clock.now();
    this.send(connection, await this.repository.unfinished(tenantId, deviceId, now));
    await this.deliverPending(connection);
  }

  async sweep(): Promise<void> {
    const connected = new Map([...this.connections.all()].map((c) => [c.device.id, c]));
    const waiting = await this.repository.devicesWithPending(
      [...connected.keys()],
      this.clock.now(),
    );
    await Promise.all(
      waiting.flatMap((deviceId) => {
        const connection = connected.get(deviceId);
        return connection === undefined ? [] : [this.deliverPending(connection)];
      }),
    );
  }

  private async deliverPending(connection: AgentConnection): Promise<void> {
    const { tenantId, id: deviceId } = connection.device;
    // Not claimed for a socket that is already closing: it would be marked sent and lost until
    // the agent's next reconnect.
    if (connection.socket.readyState !== WebSocket.OPEN) return;
    this.send(connection, await this.repository.claimPending(tenantId, deviceId, this.clock.now()));
  }

  private send(connection: AgentConnection, envelopes: Envelope[]): void {
    for (const { id, payload, signature, keyId } of envelopes) {
      if (connection.socket.readyState !== WebSocket.OPEN) return;
      const message: AgentServerMessage = { type: 'command', payload, signature, keyId };
      connection.socket.send(JSON.stringify(message));
      this.logger.log(
        { commandId: id, deviceId: connection.device.id, tenantId: connection.device.tenantId },
        'Command sent to agent',
      );
    }
  }

  /** Delivery runs in the background: a failure is logged, and the next trigger retries. */
  private async run(work: Promise<void>): Promise<void> {
    try {
      await work;
    } catch (error) {
      this.logger.error({ err: error }, 'Command delivery failed');
    }
  }
}
