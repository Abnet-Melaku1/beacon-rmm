import { type ServerMessage, tenantEventSchema, type TenantEventType } from '@beacon/shared';
import {
  Inject,
  Injectable,
  Logger,
  type OnApplicationShutdown,
  type OnModuleInit,
} from '@nestjs/common';
import { ENV } from '../config/config.module.js';
import type { Env } from '../config/env.js';
import { tenantEventsChannel } from '../events/tenant-events.js';
import { createRedisClient } from '../redis/redis.service.js';
import { LIVE_UPDATES_OPTIONS, type LiveUpdatesOptions } from './live-updates.options.js';

export type LiveListener = (message: ServerMessage) => void;

interface TenantSubscription {
  readonly listeners: Set<LiveListener>;
  readonly onMessage: (message: string) => void;
  /** Settles when Redis has confirmed the SUBSCRIBE. */
  subscribed: Promise<void>;
  /** Open while a message was sent less than `coalesceMs` ago. */
  window: NodeJS.Timeout | undefined;
  /** Events that arrived during the window, sent when it ends. */
  readonly pending: Set<TenantEventType>;
}

/**
 * Brings tenant events from Redis to this process's sockets. One Redis subscription per tenant
 * with at least one socket here, however many sockets it has, and none for the other tenants.
 */
@Injectable()
export class TenantEventHub implements OnModuleInit, OnApplicationShutdown {
  private readonly logger = new Logger(TenantEventHub.name);
  // Its own connection: one in subscribe mode can't run other commands.
  private readonly subscriber: ReturnType<typeof createRedisClient>;
  private readonly tenants = new Map<string, TenantSubscription>();
  private hasBeenReady = false;

  constructor(
    @Inject(ENV) env: Env,
    @Inject(LIVE_UPDATES_OPTIONS) private readonly options: LiveUpdatesOptions,
  ) {
    this.subscriber = createRedisClient(env.REDIS_URL);
    this.subscriber.on('error', (error: unknown) => {
      this.logger.error({ err: error }, 'Redis subscriber connection failed');
    });
    // After a reconnect the client subscribes again by itself, but what was published while it
    // was away is lost. Every socket gets `ready` again, which makes the dashboard refetch.
    this.subscriber.on('ready', () => {
      if (this.hasBeenReady) this.sendToAll({ type: 'ready' });
      this.hasBeenReady = true;
    });
  }

  onModuleInit(): void {
    this.subscriber.connect().catch((error: unknown) => {
      this.logger.error({ err: error }, 'Redis subscriber connection abandoned');
    });
  }

  /**
   * Resolves once the tenant's events reach `listener`; anything published after that is
   * delivered. Rejects when Redis can't subscribe. Call the returned function to stop.
   */
  async subscribe(tenantId: string, listener: LiveListener): Promise<() => void> {
    const tenant = this.tenants.get(tenantId) ?? this.startTenant(tenantId);
    tenant.listeners.add(listener);
    try {
      await tenant.subscribed;
    } catch (error) {
      tenant.listeners.delete(listener);
      throw error;
    }
    return () => {
      this.leave(tenantId, tenant, listener);
    };
  }

  onApplicationShutdown(): void {
    for (const tenant of this.tenants.values()) clearTimeout(tenant.window);
    this.tenants.clear();
    this.subscriber.destroy();
  }

  private startTenant(tenantId: string): TenantSubscription {
    const tenant: TenantSubscription = {
      listeners: new Set(),
      onMessage: (message) => {
        this.receive(tenant, message);
      },
      subscribed: Promise.resolve(),
      window: undefined,
      pending: new Set(),
    };
    // Every socket of the tenant that arrives meanwhile waits for this same SUBSCRIBE.
    tenant.subscribed = this.subscriber
      .subscribe(tenantEventsChannel(tenantId), tenant.onMessage)
      .catch((error: unknown) => {
        // Forgotten, so the next socket tries again instead of reusing the failure.
        if (this.tenants.get(tenantId) === tenant) this.tenants.delete(tenantId);
        throw error;
      });
    this.tenants.set(tenantId, tenant);
    return tenant;
  }

  private leave(tenantId: string, tenant: TenantSubscription, listener: LiveListener): void {
    tenant.listeners.delete(listener);
    if (tenant.listeners.size > 0 || this.tenants.get(tenantId) !== tenant) return;
    this.tenants.delete(tenantId);
    clearTimeout(tenant.window);
    // Removes only this subscription's handler: a newer one for the same tenant keeps its own.
    this.subscriber
      .unsubscribe(tenantEventsChannel(tenantId), tenant.onMessage)
      .catch((error: unknown) => {
        this.logger.warn({ err: error, tenantId }, 'Could not unsubscribe from tenant events');
      });
  }

  /** The first event is sent at once; more within `coalesceMs` are merged and sent at its end. */
  private receive(tenant: TenantSubscription, raw: string): void {
    const event = parseEvent(raw);
    if (event === undefined) {
      this.logger.warn('Ignoring a tenant event that is not valid');
      return;
    }
    if (tenant.window !== undefined) {
      tenant.pending.add(event);
      return;
    }
    this.send(tenant, [event]);
    this.openWindow(tenant);
  }

  private openWindow(tenant: TenantSubscription): void {
    tenant.window = setTimeout(() => {
      tenant.window = undefined;
      if (tenant.pending.size === 0) return;
      const events = [...tenant.pending];
      tenant.pending.clear();
      this.send(tenant, events);
      this.openWindow(tenant);
    }, this.options.coalesceMs);
  }

  private send(tenant: TenantSubscription, events: TenantEventType[]): void {
    for (const type of events) this.deliver(tenant, { type });
  }

  private sendToAll(message: ServerMessage): void {
    for (const tenant of this.tenants.values()) this.deliver(tenant, message);
  }

  private deliver(tenant: TenantSubscription, message: ServerMessage): void {
    for (const listener of tenant.listeners) {
      // One broken socket must not keep the message from the others.
      try {
        listener(message);
      } catch (error) {
        this.logger.warn({ err: error }, 'Could not deliver a live update');
      }
    }
  }
}

function parseEvent(raw: string): TenantEventType | undefined {
  try {
    const result = tenantEventSchema.safeParse(JSON.parse(raw));
    return result.success ? result.data.type : undefined;
  } catch {
    return undefined;
  }
}
