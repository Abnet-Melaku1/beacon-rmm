import {
  AUTHENTICATE_EVENT,
  authenticateDataSchema,
  EVENTS_CLOSE,
  EVENTS_PATH,
  type ServerMessage,
} from '@beacon/shared';
import { type BeforeApplicationShutdown, Inject, Logger, type OnModuleInit } from '@nestjs/common';
import {
  ConnectedSocket,
  MessageBody,
  type OnGatewayConnection,
  type OnGatewayDisconnect,
  SubscribeMessage,
  WebSocketGateway,
} from '@nestjs/websockets';
import { WebSocket } from 'ws';
import { AccessTokenService, InvalidAccessTokenError } from '../auth/access-token.service.js';
import { CLOCK, type Clock } from '../time/clock.js';
import { LIVE_UPDATES_OPTIONS, type LiveUpdatesOptions } from './live-updates.options.js';
import { TenantEventHub } from './tenant-event-hub.js';

/** Messages are tiny. A client this far behind isn't reading: drop it rather than buffer more. */
const MAX_BUFFERED_BYTES = 64 * 1024;

interface Connection {
  authDeadline: NodeJS.Timeout;
  isAuthenticating: boolean;
  /** Ends the connection when its access token expires. */
  expiry?: NodeJS.Timeout;
  stopEvents?: () => void;
  /** Set by each pong; a connection that missed one since the last ping is dead. */
  isAlive: boolean;
}

/**
 * The dashboard's live updates: after authenticating, a socket receives its tenant's events and
 * nothing else. The server only sends hints; the dashboard refetches the data over HTTP.
 */
// maxPayload: the only thing a client sends is a token; ws closes the socket on anything bigger.
@WebSocketGateway({ path: EVENTS_PATH, maxPayload: 8 * 1024 })
export class LiveUpdatesGateway
  implements
    OnGatewayConnection<WebSocket>,
    OnGatewayDisconnect<WebSocket>,
    OnModuleInit,
    BeforeApplicationShutdown
{
  private readonly logger = new Logger(LiveUpdatesGateway.name);
  private readonly connections = new Map<WebSocket, Connection>();
  private pingTimer: NodeJS.Timeout | undefined;

  constructor(
    private readonly hub: TenantEventHub,
    private readonly accessTokens: AccessTokenService,
    @Inject(CLOCK) private readonly clock: Clock,
    @Inject(LIVE_UPDATES_OPTIONS) private readonly options: LiveUpdatesOptions,
  ) {}

  onModuleInit(): void {
    this.pingTimer = setInterval(() => {
      this.pingAll();
    }, this.options.pingIntervalMs);
  }

  handleConnection(socket: WebSocket): void {
    const connection: Connection = {
      authDeadline: setTimeout(() => {
        socket.close(EVENTS_CLOSE.unauthenticated, 'Authenticate first');
      }, this.options.authTimeoutMs),
      isAuthenticating: false,
      isAlive: true,
    };
    socket.on('pong', () => {
      connection.isAlive = true;
    });
    this.connections.set(socket, connection);
  }

  handleDisconnect(socket: WebSocket): void {
    const connection = this.connections.get(socket);
    if (connection === undefined) return;
    this.connections.delete(socket);
    clearTimeout(connection.authDeadline);
    clearTimeout(connection.expiry);
    connection.stopEvents?.();
  }

  @SubscribeMessage(AUTHENTICATE_EVENT)
  async authenticate(
    @ConnectedSocket() socket: WebSocket,
    @MessageBody() data: unknown,
  ): Promise<void> {
    const connection = this.connections.get(socket);
    // Once per socket: a second token can't switch it to another user or tenant.
    if (connection === undefined || connection.isAuthenticating) return;
    connection.isAuthenticating = true;

    const parsed = authenticateDataSchema.safeParse(data);
    let verified;
    try {
      verified = await this.accessTokens.verifyWithExpiry(
        parsed.success ? parsed.data.token : undefined,
      );
    } catch (error) {
      if (!(error instanceof InvalidAccessTokenError)) {
        this.logger.error({ err: error }, 'Could not check a live-update token');
      }
      socket.close(EVENTS_CLOSE.unauthenticated, 'Invalid or expired token');
      return;
    }
    clearTimeout(connection.authDeadline);

    const { user, expiresAt } = verified;
    let stopEvents;
    try {
      stopEvents = await this.hub.subscribe(user.tenantId, (message) => {
        this.send(socket, message);
      });
    } catch (error) {
      this.logger.warn({ err: error, tenantId: user.tenantId }, 'Live updates are unavailable');
      socket.close(EVENTS_CLOSE.unavailable, 'Live updates are unavailable');
      return;
    }
    // Closed while subscribing: handleDisconnect already ran and had nothing to stop.
    if (!this.connections.has(socket)) {
      stopEvents();
      return;
    }
    connection.stopEvents = stopEvents;
    connection.expiry = setTimeout(
      () => {
        socket.close(EVENTS_CLOSE.unauthenticated, 'Token expired');
      },
      Math.max(0, expiresAt.getTime() - this.clock.now().getTime()),
    );
    // Only now: anything the dashboard loads after `ready` can't miss a change.
    this.send(socket, { type: 'ready' });
    this.logger.debug({ tenantId: user.tenantId, userId: user.userId }, 'Live updates started');
  }

  // Before the server closes them: 1001 "going away" tells clients to reconnect, maybe elsewhere.
  beforeApplicationShutdown(): void {
    clearInterval(this.pingTimer);
    for (const socket of this.connections.keys()) socket.close(1001, 'Server shutting down');
  }

  private send(socket: WebSocket, message: ServerMessage): void {
    if (socket.readyState !== WebSocket.OPEN) return;
    if (socket.bufferedAmount > MAX_BUFFERED_BYTES) {
      socket.terminate();
      return;
    }
    socket.send(JSON.stringify(message));
  }

  private pingAll(): void {
    for (const [socket, connection] of this.connections) {
      if (!connection.isAlive) {
        // No pong since the last ping: no close handshake either, it would wait for a dead peer.
        socket.terminate();
        continue;
      }
      connection.isAlive = false;
      socket.ping();
    }
  }
}
