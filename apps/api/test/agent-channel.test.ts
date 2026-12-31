import { randomUUID } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import { AGENT_CHANNEL_PATH, AGENT_CLOSE } from '../src/agent-channel/agent-channel.protocol.js';
import { AgentConnections } from '../src/agent-channel/agent-connections.js';
import { createApp } from '../src/app.js';
import { hashSecret } from '../src/devices/secrets.js';
import { testEnv } from './support/env.js';
import { startMigratedPostgres, type TestPostgres } from './support/postgres.js';

// The first credential check opens a database connection, which is slow on a busy test machine.
const READY_TIMEOUT = { timeout: 5_000 };

interface Agent {
  socket: WebSocket;
  messages: unknown[];
  closed: Promise<{ code: number; reason: string }>;
}

async function listen(env: ReturnType<typeof testEnv>) {
  const app = await createApp(env);
  await app.listen(0, '127.0.0.1');
  const { port } = app.getHttpServer().address() as AddressInfo;
  return { app, url: `ws://127.0.0.1:${String(port)}${AGENT_CHANNEL_PATH}` };
}

function connect(url: string, credential?: string): Promise<Agent> {
  return new Promise((resolve, reject) => {
    const headers = credential === undefined ? {} : { authorization: `Bearer ${credential}` };
    const socket = new WebSocket(url, { headers });
    const messages: unknown[] = [];
    socket.on('message', (data) => {
      if (!Buffer.isBuffer(data)) throw new Error('Expected a text frame');
      messages.push(JSON.parse(data.toString('utf8')));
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

describe(AGENT_CHANNEL_PATH, () => {
  let postgres: TestPostgres;
  let pool: pg.Pool;
  let app: NestFastifyApplication;
  let url: string;
  let connections: AgentConnections;

  beforeAll(async () => {
    postgres = await startMigratedPostgres();
    pool = new pg.Pool({ connectionString: postgres.url });
    ({ app, url } = await listen(testEnv({ DATABASE_URL: postgres.url })));
    connections = app.get(AgentConnections);
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
    await postgres.stop();
  });

  const createDevice = async () => {
    const device = {
      id: randomUUID(),
      tenantId: randomUUID(),
      credential: `bcn_device_${randomUUID()}`,
    };
    await pool.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [device.tenantId, 'Acme']);
    await pool.query(
      `INSERT INTO devices (id, tenant_id, hostname, os, credential_hash)
       VALUES ($1, $2, 'web-01', 'linux', $3)`,
      [device.id, device.tenantId, hashSecret(device.credential)],
    );
    return device;
  };

  type Device = Awaited<ReturnType<typeof createDevice>>;

  const connectAs = async (device: Device) => {
    const agent = await connect(url, device.credential);
    await vi.waitFor(() => {
      expect(agent.messages).toEqual([{ type: 'ready' }]);
    }, READY_TIMEOUT);
    return agent;
  };

  const connectedSocket = (device: Device) => connections.get(device.tenantId, device.id)?.socket;

  it('registers an agent with a valid credential, then sends ready', async () => {
    const device = await createDevice();
    await connectAs(device);

    expect(connectedSocket(device)).toBeDefined();
    expect(connections.get(randomUUID(), device.id)).toBeUndefined();
  });

  it.each([
    ['no credential', undefined],
    ['an unknown credential', `bcn_device_${randomUUID()}`],
    ['a malformed credential', 'not-a-credential'],
  ])('closes a socket with %s, without registering it', async (_case, credential) => {
    const agent = await connect(url, credential);

    expect(await agent.closed).toEqual({
      code: AGENT_CLOSE.unauthenticated,
      reason: 'Invalid device credential',
    });
    expect(agent.messages).toEqual([]);
  });

  it('replaces the connection of a device that connects again, and keeps the newer one', async () => {
    const device = await createDevice();
    const first = await connectAs(device);
    const second = await connectAs(device);

    expect((await first.closed).code).toBe(AGENT_CLOSE.replaced);
    // The old socket's close ran after the new one registered: the new one must survive it.
    expect(connectedSocket(device)).toBeDefined();
    second.socket.close();
    await second.closed;
    await vi.waitFor(() => {
      expect(connectedSocket(device)).toBeUndefined();
    });
  });

  it('closes with "unavailable" when credentials cannot be checked, so the agent retries', async () => {
    // No DATABASE_URL: the test default points at a port where nothing listens.
    const down = await listen(testEnv({}));
    try {
      const agent = await connect(down.url, `bcn_device_${randomUUID()}`);

      expect((await agent.closed).code).toBe(AGENT_CLOSE.unavailable);
    } finally {
      await down.app.close();
    }
  });

  it('closes every agent with 1001 when the server shuts down', async () => {
    const own = await listen(testEnv({ DATABASE_URL: postgres.url }));
    const device = await createDevice();
    const agent = await connect(own.url, device.credential);
    await vi.waitFor(() => {
      expect(agent.messages).toEqual([{ type: 'ready' }]);
    }, READY_TIMEOUT);

    await own.app.close();

    expect((await agent.closed).code).toBe(1001);
  });
});
