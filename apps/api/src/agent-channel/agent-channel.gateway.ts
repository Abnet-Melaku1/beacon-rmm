import type { IncomingMessage } from 'node:http';
import { type BeforeApplicationShutdown, Inject, Logger, type OnModuleInit } from '@nestjs/common';
import {
  type OnGatewayConnection,
  type OnGatewayDisconnect,
  WebSocketGateway,
} from '@nestjs/websockets';
import { WebSocket } from 'ws';
import { DeviceAuthService, InvalidDeviceCredentialError } from '../devices/device-auth.service.js';
import { parseBearerToken } from '../http/bearer-token.js';
import { SocketLiveness } from '../websockets/socket-liveness.js';
import {
  AGENT_CHANNEL_PATH,
  AGENT_CLOSE,
  type AgentServerMessage,
} from './agent-channel.protocol.js';
import { AGENT_CHANNEL_OPTIONS, type AgentChannelOptions } from './agent-channel.options.js';
import { AgentConnections } from './agent-connections.js';
import { CommandDelivery } from './command-delivery.js';

/**
 * Accepts the agents' command channel. The credential is checked right after the upgrade, from
 * the upgrade request's headers; a socket that fails is closed before it is registered, and
 * anything it sent meanwhile is ignored (no message handlers exist yet).
 */
// maxPayload: room for command output (slice 3.5); ws closes the socket on anything bigger.
@WebSocketGateway({ path: AGENT_CHANNEL_PATH, maxPayload: 64 * 1024 })
export class AgentChannelGateway
  implements
    OnGatewayConnection<WebSocket>,
    OnGatewayDisconnect<WebSocket>,
    OnModuleInit,
    BeforeApplicationShutdown
{
  private readonly logger = new Logger(AgentChannelGateway.name);
  /** Every open socket, registered or still authenticating, so shutdown can close them all. */
  private readonly sockets = new Set<WebSocket>();
  private readonly liveness: SocketLiveness;

  constructor(
    private readonly deviceAuth: DeviceAuthService,
    private readonly connections: AgentConnections,
    private readonly delivery: CommandDelivery,
    @Inject(AGENT_CHANNEL_OPTIONS) options: AgentChannelOptions,
  ) {
    this.liveness = new SocketLiveness(options.pingIntervalMs);
  }

  onModuleInit(): void {
    this.liveness.start();
  }

  async handleConnection(socket: WebSocket, request: IncomingMessage): Promise<void> {
    this.sockets.add(socket);
    this.liveness.track(socket);

    let device;
    try {
      device = await this.deviceAuth.authenticate(parseBearerToken(request.headers.authorization));
    } catch (error) {
      if (error instanceof InvalidDeviceCredentialError) {
        socket.close(AGENT_CLOSE.unauthenticated, 'Invalid device credential');
      } else {
        this.logger.error({ err: error }, 'Could not check an agent credential');
        socket.close(AGENT_CLOSE.unavailable, 'Try again later');
      }
      return;
    }
    // Closed during the lookup: handleDisconnect already ran, and registering would leak it.
    if (socket.readyState !== WebSocket.OPEN) return;

    const replaced = this.connections.register(device, socket);
    const context = { deviceId: device.id, tenantId: device.tenantId };
    if (replaced !== undefined) {
      // Usually a reconnect after a network blip, the old socket not yet known dead. Over and over,
      // it means two machines use one credential: the warnings make that visible.
      this.logger.warn(context, 'Agent connected again; closing its previous connection');
      replaced.socket.close(AGENT_CLOSE.replaced, 'Replaced by a newer connection');
    } else {
      this.logger.log(context, 'Agent connected');
    }
    this.send(socket, { type: 'ready' });
    try {
      await this.delivery.connected({ device, socket });
    } catch (error) {
      // The sweep delivers what this missed.
      this.logger.error({ err: error, ...context }, 'Could not deliver commands on connect');
    }
  }

  handleDisconnect(socket: WebSocket): void {
    this.sockets.delete(socket);
    this.liveness.untrack(socket);
    const connection = this.connections.unregister(socket);
    if (connection !== undefined) {
      const { id: deviceId, tenantId } = connection.device;
      this.logger.log({ deviceId, tenantId }, 'Agent disconnected');
    }
  }

  // 1001 "going away": the agent reconnects, to another instance if there is one.
  beforeApplicationShutdown(): void {
    this.liveness.stop();
    for (const socket of this.sockets) socket.close(1001, 'Server shutting down');
  }

  private send(socket: WebSocket, message: AgentServerMessage): void {
    if (socket.readyState === WebSocket.OPEN) socket.send(JSON.stringify(message));
  }
}
