import { createPublicKey, randomUUID, verify } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { CommandResponse } from '@beacon/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import pg from 'pg';
import { createClient } from 'redis';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { AGENT_CHANNEL_BUS } from '../src/agent-channel/agent-channel-bus.js';
import { AGENT_CHANNEL_PATH, AGENT_CLOSE } from '../src/agent-channel/agent-channel.protocol.js';
import { CommandDelivery } from '../src/agent-channel/command-delivery.js';
import { CommandDeliveryRepository } from '../src/agent-channel/command-delivery.repository.js';
import { createApp } from '../src/app.js';
import { AccessTokenService } from '../src/auth/access-token.service.js';
import { COMMAND_SIGNATURE_CONTEXT, CommandSigner } from '../src/commands/command-signer.js';
import { COMMAND_TTL_MS } from '../src/commands/commands.controller.js';
import { CommandsRepository } from '../src/commands/commands.repository.js';
import { hashSecret } from '../src/devices/secrets.js';
import type { Clock } from '../src/time/clock.js';
import { testEnv } from './support/env.js';
import { startMigratedPostgres, type TestPostgres } from './support/postgres.js';
import { startRedis, type TestRedis } from './support/redis.js';

const PASSWORD_HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';
const WAIT = { timeout: 5_000 };

interface AgentMessage {
  type: string;
  payload?: string;
  signature?: string;
  keyId?: string;
}

interface Agent {
  socket: WebSocket;
  messages: AgentMessage[];
  closed: Promise<{ code: number; reason: string }>;
}

describe('command delivery', () => {
  let now = new Date();
  const clock: Clock = { now: () => now };
  let postgres: TestPostgres;
  let redis: TestRedis;
  let pool: pg.Pool;
  let redisClient: ReturnType<typeof createClient>;
  // Two API instances on one database and one Redis, as behind a load balancer.
  let a: { app: NestFastifyApplication; url: string };
  let b: { app: NestFastifyApplication; url: string };

  const listen = async (env: ReturnType<typeof testEnv>) => {
    // No sweeps unless a test runs one: every delivery must come from the trigger under test.
    const app = await createApp(env, {
      clock,
      agentChannel: { commandSweepIntervalMs: 3_600_000 },
    });
    await app.listen(0, '127.0.0.1');
    const { port } = app.getHttpServer().address() as AddressInfo;
    return { app, url: `ws://127.0.0.1:${String(port)}${AGENT_CHANNEL_PATH}` };
  };

  beforeAll(async () => {
    [postgres, redis] = await Promise.all([startMigratedPostgres(), startRedis()]);
    pool = new pg.Pool({ connectionString: postgres.url });
    redisClient = createClient({ url: redis.url });
    await redisClient.connect();
    const env = testEnv({ DATABASE_URL: postgres.url, REDIS_URL: redis.url });
    [a, b] = await Promise.all([listen(env), listen(env)]);
    // Both instances listen on the bus before any test publishes to it.
    await vi.waitFor(async () => {
      expect((await redisClient.pubSubNumSub(AGENT_CHANNEL_BUS))[AGENT_CHANNEL_BUS]).toBe(2);
    }, WAIT);
  });

  afterAll(async () => {
    await Promise.all([a.app.close(), b.app.close()]);
    redisClient.destroy();
    await pool.end();
    await Promise.all([postgres.stop(), redis.container.stop()]);
  });

  const createTenant = async () => {
    const tenantId = randomUUID();
    await pool.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [tenantId, 'Acme']);
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO users (tenant_id, email, password_hash, role)
       VALUES ($1, $2, $3, 'technician') RETURNING id`,
      [tenantId, `${randomUUID()}@example.com`, PASSWORD_HASH],
    );
    const userId = rows[0]?.id ?? '';
    const { token } = await a.app
      .get(AccessTokenService)
      .issue({ userId, tenantId, role: 'technician' });
    return { tenantId, userId, headers: { authorization: `Bearer ${token}` } };
  };

  type Tenant = Awaited<ReturnType<typeof createTenant>>;

  const createDevice = async ({ tenantId }: Tenant) => {
    const device = { id: randomUUID(), credential: `bcn_device_${randomUUID()}` };
    await pool.query(
      `INSERT INTO devices (id, tenant_id, hostname, os, credential_hash)
       VALUES ($1, $2, 'web-01', 'linux', $3)`,
      [device.id, tenantId, hashSecret(device.credential)],
    );
    return device;
  };

  type Device = Awaited<ReturnType<typeof createDevice>>;

  /** Through the HTTP API of `via`, which publishes the hint. */
  const issue = async (
    via: NestFastifyApplication,
    tenant: Tenant,
    device: Device,
    script = 'uptime',
  ) => {
    const response = await via.inject({
      method: 'POST',
      url: `/v1/devices/${device.id}/commands`,
      headers: tenant.headers,
      payload: { shell: 'bash', script },
    });
    expect(response.statusCode).toBe(201);
    return response.json<CommandResponse>().id;
  };

  const connect = (url: string, device: Device): Promise<Agent> =>
    new Promise((resolve, reject) => {
      const socket = new WebSocket(url, {
        headers: { authorization: `Bearer ${device.credential}` },
      });
      const messages: AgentMessage[] = [];
      socket.on('message', (data) => {
        if (!Buffer.isBuffer(data)) throw new Error('Expected a text frame');
        messages.push(JSON.parse(data.toString('utf8')) as AgentMessage);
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

  const connectReady = async (url: string, device: Device) => {
    const agent = await connect(url, device);
    await vi.waitFor(() => {
      expect(agent.messages[0]?.type).toBe('ready');
    }, WAIT);
    return agent;
  };

  /** The commands received, checked as the agent will: signature first, then the payload. */
  const receivedCommands = (agent: Agent) => {
    const { keyId, publicKey } = a.app.get(CommandSigner).publicKey;
    const spki = Buffer.concat([
      Buffer.from('302a300506032b6570032100', 'hex'),
      Buffer.from(publicKey, 'base64'),
    ]);
    const key = createPublicKey({ key: spki, format: 'der', type: 'spki' });
    return agent.messages
      .filter((message) => message.type === 'command')
      .map(({ payload = '', signature = '', keyId: messageKeyId }) => {
        expect(messageKeyId).toBe(keyId);
        const valid = verify(
          null,
          Buffer.from(COMMAND_SIGNATURE_CONTEXT + payload),
          key,
          Buffer.from(signature, 'base64'),
        );
        expect(valid).toBe(true);
        return JSON.parse(payload) as { commandId: string; deviceId: string; script: string };
      });
  };

  const commandIds = (agent: Agent) => receivedCommands(agent).map((c) => c.commandId);

  const statusOf = async (commandId: string) =>
    (await pool.query<{ status: string }>('SELECT status FROM commands WHERE id = $1', [commandId]))
      .rows[0]?.status;

  it('delivers a command created on another instance, signed, right away', async () => {
    const tenant = await createTenant();
    const device = await createDevice(tenant);
    const agent = await connectReady(a.url, device);

    const commandId = await issue(b.app, tenant, device, 'Get-Service spooler');

    await vi.waitFor(() => {
      expect(receivedCommands(agent)).toMatchObject([
        { commandId, deviceId: device.id, script: 'Get-Service spooler' },
      ]);
    }, WAIT);
    expect(await statusOf(commandId)).toBe('sent');
    agent.socket.close();
  });

  it('sends only to the device it is for', async () => {
    const tenant = await createTenant();
    const [target, sibling] = [await createDevice(tenant), await createDevice(tenant)];
    const other = await createTenant();
    const stranger = await createDevice(other);
    const agents = await Promise.all(
      [target, sibling, stranger].map((d) => connectReady(a.url, d)),
    );

    const commandId = await issue(a.app, tenant, target);

    await vi.waitFor(() => {
      expect(commandIds(agents[0] as Agent)).toEqual([commandId]);
    }, WAIT);
    expect(commandIds(agents[1] as Agent)).toEqual([]);
    expect(commandIds(agents[2] as Agent)).toEqual([]);
    for (const agent of agents) agent.socket.close();
  });

  it('delivers what waited while the agent was away, oldest first, when it connects', async () => {
    const tenant = await createTenant();
    const device = await createDevice(tenant);
    const first = await issue(a.app, tenant, device, 'first');
    const second = await issue(a.app, tenant, device, 'second');

    const agent = await connectReady(b.url, device);

    await vi.waitFor(() => {
      expect(commandIds(agent)).toEqual([first, second]);
    }, WAIT);
    agent.socket.close();
  });

  it('never delivers a command that expired while the agent was away', async () => {
    const tenant = await createTenant();
    const device = await createDevice(tenant);
    const started = now;
    const commandId = await issue(a.app, tenant, device);
    now = new Date(started.getTime() + COMMAND_TTL_MS + 1);
    try {
      const agent = await connectReady(a.url, device);
      await a.app.get(CommandDelivery).sweep();

      expect(commandIds(agent)).toEqual([]);
      expect(await statusOf(commandId)).toBe('pending');
      agent.socket.close();
    } finally {
      now = started;
    }
  });

  it('sends an unfinished command again after a reconnect, since the old socket may have lost it', async () => {
    const tenant = await createTenant();
    const device = await createDevice(tenant);
    const first = await connectReady(a.url, device);
    const commandId = await issue(a.app, tenant, device);
    await vi.waitFor(() => {
      expect(commandIds(first)).toEqual([commandId]);
    }, WAIT);
    first.socket.close();
    await first.closed;

    const second = await connectReady(a.url, device);

    await vi.waitFor(() => {
      expect(commandIds(second)).toEqual([commandId]);
    }, WAIT);
    second.socket.close();
  });

  it('delivers at the next sweep a command whose hint was lost', async () => {
    const tenant = await createTenant();
    const device = await createDevice(tenant);
    const agent = await connectReady(a.url, device);
    // Created without the HTTP endpoint, so without a hint: as if Redis was down at that moment.
    const created = await a.app.get(CommandsRepository).create({
      tenantId: tenant.tenantId,
      deviceId: device.id,
      userId: tenant.userId,
      request: { shell: 'bash', script: 'uptime', timeoutSeconds: 60 },
      idempotencyKey: undefined,
      now,
      expiresAt: new Date(now.getTime() + COMMAND_TTL_MS),
    });
    if (created.outcome !== 'created') throw new Error('not created');
    expect(commandIds(agent)).toEqual([]);

    await a.app.get(CommandDelivery).sweep();

    await vi.waitFor(() => {
      expect(commandIds(agent)).toEqual([created.command.id]);
    }, WAIT);
    agent.socket.close();
  });

  it('lets exactly one of many simultaneous claims take a command', async () => {
    const tenant = await createTenant();
    const device = await createDevice(tenant);
    const commandId = await issue(a.app, tenant, device);

    const claims = await Promise.all(
      Array.from({ length: 5 }, () =>
        a.app.get(CommandDeliveryRepository).claimPending(tenant.tenantId, device.id, now),
      ),
    );

    expect(claims.flat().map((envelope) => envelope.id)).toEqual([commandId]);
  });

  it('closes the socket an instance still holds when the device connects to another one', async () => {
    const tenant = await createTenant();
    const device = await createDevice(tenant);
    const stale = await connectReady(a.url, device);

    const fresh = await connectReady(b.url, device);

    expect(await stale.closed).toEqual({
      code: AGENT_CLOSE.replaced,
      reason: 'Connected to another server',
    });
    // Commands now come from b only.
    const commandId = await issue(a.app, tenant, device);
    await vi.waitFor(() => {
      expect(commandIds(fresh)).toEqual([commandId]);
    }, WAIT);
    fresh.socket.close();
  });
});
