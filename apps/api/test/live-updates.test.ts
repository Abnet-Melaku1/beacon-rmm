import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { EVENTS_CLOSE, EVENTS_PATH, type ServerMessage, serverMessageSchema } from '@beacon/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import { createClient } from 'redis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { createApp } from '../src/app.js';
import { ACCESS_TOKEN_TTL_SECONDS, AccessTokenService } from '../src/auth/access-token.service.js';
import { tenantEventsChannel } from '../src/events/tenant-events.js';
import type { Clock } from '../src/time/clock.js';
import { testEnv } from './support/env.js';
import { startRedis, type TestRedis } from './support/redis.js';

const COALESCE_MS = 200;
const OPTIONS = { authTimeoutMs: 300, coalesceMs: COALESCE_MS, pingIntervalMs: 60_000 };

interface Client {
  socket: WebSocket;
  messages: ServerMessage[];
  closed: Promise<{ code: number; reason: string }>;
}

/** Starts the app on a free port. No Postgres: live updates need only Redis and the JWT secret. */
async function listen(env: ReturnType<typeof testEnv>, clock: Clock) {
  const app = await createApp(env, { clock, liveUpdates: OPTIONS });
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as AddressInfo;
  return { app, url: `ws://127.0.0.1:${String(port)}${EVENTS_PATH}` };
}

function connect(url: string): Promise<Client> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(url);
    const messages: ServerMessage[] = [];
    socket.on('message', (data) => {
      // The server sends text frames only, which arrive as one Buffer.
      if (!Buffer.isBuffer(data)) throw new Error('Expected a text frame');
      messages.push(serverMessageSchema.parse(JSON.parse(data.toString('utf8'))));
    });
    const closed = new Promise<{ code: number; reason: string }>((done) => {
      socket.on('close', (code, reason) => {
        done({ code, reason: reason.toString() });
      });
    });
    socket.once('open', () => {
      resolve({ socket, messages, closed });
    });
    socket.once('error', reject);
  });
}

const authenticate = (client: Client, token: string) => {
  client.socket.send(JSON.stringify({ event: 'authenticate', data: { token } }));
};

const types = (client: Client) => client.messages.map((message) => message.type);

describe(EVENTS_PATH, () => {
  let now = new Date();
  const clock: Clock = { now: () => now };
  let redis: TestRedis;
  let publisher: ReturnType<typeof createClient>;
  let app: NestFastifyApplication;
  let url: string;
  let tokens: AccessTokenService;

  beforeAll(async () => {
    redis = await startRedis();
    publisher = createClient({ url: redis.url });
    await publisher.connect();
    ({ app, url } = await listen(testEnv({ REDIS_URL: redis.url }), clock));
    tokens = app.get(AccessTokenService);
  });

  afterAll(async () => {
    await app.close();
    publisher.destroy();
    await redis.container.stop();
  });

  const tokenFor = async (tenantId: string) =>
    (await tokens.issue({ userId: randomUUID(), tenantId, role: 'viewer' })).token;

  /** A socket that is authenticated for `tenantId` and has received `ready`. */
  const connectAs = async (tenantId: string) => {
    const client = await connect(url);
    authenticate(client, await tokenFor(tenantId));
    await vi.waitFor(() => {
      expect(types(client)).toEqual(['ready']);
    });
    return client;
  };

  const publish = (tenantId: string, type: string) =>
    publisher.publish(tenantEventsChannel(tenantId), JSON.stringify({ type }));

  const subscriptions = async (tenantId: string) =>
    (await publisher.pubSubNumSub(tenantEventsChannel(tenantId)))[tenantEventsChannel(tenantId)];

  it('closes a socket that does not authenticate in time', async () => {
    const client = await connect(url);

    expect(await client.closed).toEqual({
      code: EVENTS_CLOSE.unauthenticated,
      reason: 'Authenticate first',
    });
  });

  it('closes a socket that sends an invalid token', async () => {
    const client = await connect(url);
    authenticate(client, 'not-a-token');

    expect((await client.closed).code).toBe(EVENTS_CLOSE.unauthenticated);
    expect(client.messages).toEqual([]);
  });

  it("sends ready, then its own tenant's events and no one else's", async () => {
    const tenantId = randomUUID();
    const client = await connectAs(tenantId);

    await publish(randomUUID(), 'alerts.changed');
    await publish(tenantId, 'devices.changed');

    await vi.waitFor(() => {
      expect(types(client)).toEqual(['ready', 'devices.changed']);
    });
    client.socket.close();
  });

  it('merges a burst of events into one now and one at the end of the window', async () => {
    const tenantId = randomUUID();
    const client = await connectAs(tenantId);

    for (let i = 0; i < 5; i++) await publish(tenantId, 'devices.changed');
    await publish(tenantId, 'alerts.changed');
    // Not valid events: ignored, the socket stays open.
    await publisher.publish(tenantEventsChannel(tenantId), '{"type":"drop.tables"}');

    await vi.waitFor(() => {
      expect(types(client)).toEqual([
        'ready',
        'devices.changed',
        'devices.changed',
        'alerts.changed',
      ]);
    });
    await new Promise((resolve) => setTimeout(resolve, COALESCE_MS * 2));
    expect(client.messages).toHaveLength(4);
    client.socket.close();
  });

  it("subscribes once per tenant, and unsubscribes when the tenant's last socket closes", async () => {
    const tenantId = randomUUID();
    const first = await connectAs(tenantId);
    const second = await connectAs(tenantId);
    expect(await subscriptions(tenantId)).toBe(1);

    await publish(tenantId, 'alerts.changed');
    await vi.waitFor(() => {
      expect(types(first)).toEqual(['ready', 'alerts.changed']);
      expect(types(second)).toEqual(['ready', 'alerts.changed']);
    });

    first.socket.close();
    await first.closed;
    expect(await subscriptions(tenantId)).toBe(1);

    second.socket.close();
    await vi.waitFor(async () => {
      expect(await subscriptions(tenantId)).toBe(0);
    });
  });

  it('ignores a second authenticate, so a socket cannot switch tenants', async () => {
    const tenantId = randomUUID();
    const otherTenant = randomUUID();
    const client = await connectAs(tenantId);

    authenticate(client, await tokenFor(otherTenant));
    await publish(otherTenant, 'devices.changed');
    await publish(tenantId, 'alerts.changed');

    await vi.waitFor(() => {
      expect(types(client)).toEqual(['ready', 'alerts.changed']);
    });
    client.socket.close();
  });

  it('closes the socket when its access token expires', async () => {
    // On a whole second: a JWT's `exp` is in seconds, so a fraction would shorten the token.
    const issuedAt = new Date(Math.floor(Date.now() / 1000) * 1000);
    now = issuedAt;
    const token = await tokenFor(randomUUID());
    // 200 ms before the token expires.
    now = new Date(issuedAt.getTime() + ACCESS_TOKEN_TTL_SECONDS * 1000 - 200);

    const client = await connect(url);
    authenticate(client, token);

    expect(await client.closed).toEqual({
      code: EVENTS_CLOSE.unauthenticated,
      reason: 'Token expired',
    });
    expect(types(client)).toEqual(['ready']);
    now = new Date();
  });

  it('closes with "unavailable" when Redis is down, so the dashboard falls back to polling', async () => {
    // No REDIS_URL: the test default points at a port where nothing listens.
    const down = await listen(testEnv({}), clock);
    try {
      const client = await connect(down.url);
      authenticate(client, await tokenFor(randomUUID()));

      expect((await client.closed).code).toBe(EVENTS_CLOSE.unavailable);
    } finally {
      await down.app.close();
    }
  });
});
