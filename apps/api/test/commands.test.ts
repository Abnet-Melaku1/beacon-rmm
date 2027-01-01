import { createPublicKey, randomUUID, verify } from 'node:crypto';
import {
  type AuditLogResponse,
  type CommandListResponse,
  type CommandResponse,
  type UserRole,
} from '@beacon/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { AccessTokenService } from '../src/auth/access-token.service.js';
import { COMMAND_SIGNATURE_CONTEXT, CommandSigner } from '../src/commands/command-signer.js';
import { COMMAND_TTL_MS } from '../src/commands/commands.controller.js';
import type { Clock } from '../src/time/clock.js';
import { testEnv } from './support/env.js';
import { startMigratedPostgres, type TestPostgres } from './support/postgres.js';

const PASSWORD_HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';
const REQUEST = { shell: 'powershell', script: 'Get-Service spooler', timeoutSeconds: 60 };

describe('/v1/devices/:id/commands and /v1/audit-log', () => {
  let now = new Date('2026-06-01T12:00:00.000Z');
  const clock: Clock = { now: () => now };
  let postgres: TestPostgres;
  let pool: pg.Pool;
  let app: NestFastifyApplication;

  beforeAll(async () => {
    postgres = await startMigratedPostgres();
    pool = new pg.Pool({ connectionString: postgres.url });
    app = await createApp(testEnv({ DATABASE_URL: postgres.url }), { clock });
    await app.init();
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
    await postgres.stop();
  });

  const createTenant = async () => {
    const tenantId = randomUUID();
    await pool.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [tenantId, 'Acme']);
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO devices (tenant_id, hostname, os, credential_hash)
       VALUES ($1, 'web-01', 'windows', encode(sha256(gen_random_uuid()::text::bytea), 'hex'))
       RETURNING id`,
      [tenantId],
    );
    return { tenantId, deviceId: rows[0]?.id ?? '' };
  };

  type Tenant = Awaited<ReturnType<typeof createTenant>>;

  const login = async ({ tenantId }: Tenant, role: UserRole = 'technician') => {
    const email = `${randomUUID()}@example.com`;
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO users (tenant_id, email, password_hash, role) VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [tenantId, email, PASSWORD_HASH, role],
    );
    const { token } = await app
      .get(AccessTokenService)
      .issue({ userId: rows[0]?.id ?? '', tenantId, role });
    return { email, headers: { authorization: `Bearer ${token}` } };
  };

  type Session = Awaited<ReturnType<typeof login>>;

  const create = (
    session: Session,
    deviceId: string,
    payload: object = REQUEST,
    idempotencyKey?: string,
  ) =>
    app.inject({
      method: 'POST',
      url: `/v1/devices/${deviceId}/commands`,
      headers: {
        ...session.headers,
        ...(idempotencyKey === undefined ? {} : { 'idempotency-key': idempotencyKey }),
      },
      payload,
    });

  const list = (session: Session, deviceId: string) =>
    app.inject({ url: `/v1/devices/${deviceId}/commands`, headers: session.headers });

  const auditLog = async (tenant: Tenant) => {
    const response = await app.inject({
      url: '/v1/audit-log',
      headers: (await login(tenant, 'admin')).headers,
    });
    return response.json<AuditLogResponse>().entries;
  };

  const rowCount = async (table: 'commands' | 'audit_log', tenantId: string) =>
    Number(
      (
        await pool.query<{ count: string }>(`SELECT count(*) FROM ${table} WHERE tenant_id = $1`, [
          tenantId,
        ])
      ).rows[0]?.count,
    );

  it('creates a pending command that expires in 10 minutes, and audits it', async () => {
    const tenant = await createTenant();
    const technician = await login(tenant);

    const response = await create(technician, tenant.deviceId);

    expect(response.statusCode).toBe(201);
    const command = response.json<CommandResponse>();
    expect(command).toEqual({
      id: expect.any(String) as string,
      deviceId: tenant.deviceId,
      ...REQUEST,
      status: 'pending',
      requestedBy: technician.email,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + COMMAND_TTL_MS).toISOString(),
    });
    expect(await auditLog(tenant)).toEqual([
      {
        id: expect.any(String) as string,
        action: 'command.created',
        actor: technician.email,
        targetId: command.id,
        details: {
          deviceId: tenant.deviceId,
          ...REQUEST,
          signingKeyId: app.get(CommandSigner).publicKey.keyId,
        },
        at: now.toISOString(),
      },
    ]);
  });

  it('stores a payload signed with the published key, describing exactly this command', async () => {
    const tenant = await createTenant();
    const command = (await create(await login(tenant), tenant.deviceId)).json<CommandResponse>();
    const { rows } = await pool.query<{
      signed_payload: string;
      signature: string;
      signing_key_id: string;
    }>('SELECT signed_payload, signature, signing_key_id FROM commands WHERE id = $1', [
      command.id,
    ]);
    const stored = rows[0];
    if (stored === undefined) throw new Error('command not stored');

    const { keyId, publicKey } = app.get(CommandSigner).publicKey;
    const spki = Buffer.concat([
      Buffer.from('302a300506032b6570032100', 'hex'),
      Buffer.from(publicKey, 'base64'),
    ]);
    expect(stored.signing_key_id).toBe(keyId);
    expect(
      verify(
        null,
        Buffer.from(COMMAND_SIGNATURE_CONTEXT + stored.signed_payload),
        createPublicKey({ key: spki, format: 'der', type: 'spki' }),
        Buffer.from(stored.signature, 'base64'),
      ),
    ).toBe(true);
    expect(JSON.parse(stored.signed_payload)).toEqual({
      version: 1,
      commandId: command.id,
      tenantId: tenant.tenantId,
      deviceId: tenant.deviceId,
      ...REQUEST,
      issuedAt: command.createdAt,
      expiresAt: command.expiresAt,
      nonce: expect.any(String) as string,
    });
  });

  it('uses a 5-minute timeout when none is given', async () => {
    const tenant = await createTenant();
    const response = await create(await login(tenant), tenant.deviceId, {
      shell: 'bash',
      script: 'uptime',
    });

    expect(response.json<CommandResponse>().timeoutSeconds).toBe(300);
  });

  it('refuses viewers, and writes nothing', async () => {
    const tenant = await createTenant();
    const viewer = await login(tenant, 'viewer');

    expect((await create(viewer, tenant.deviceId)).statusCode).toBe(403);
    expect((await list(viewer, tenant.deviceId)).statusCode).toBe(403);
    expect(await rowCount('commands', tenant.tenantId)).toBe(0);
    expect(await rowCount('audit_log', tenant.tenantId)).toBe(0);
  });

  it("answers 404 for another tenant's device, and writes nothing", async () => {
    const mine = await createTenant();
    const theirs = await createTenant();
    const technician = await login(mine);

    expect((await create(technician, theirs.deviceId)).statusCode).toBe(404);
    expect((await list(technician, theirs.deviceId)).statusCode).toBe(404);
    expect(await rowCount('commands', mine.tenantId)).toBe(0);
    expect(await rowCount('commands', theirs.tenantId)).toBe(0);
  });

  it.each([
    ['an unknown shell', { ...REQUEST, shell: 'python' }],
    ['an empty script', { ...REQUEST, script: '' }],
    ['a script over 16 KiB', { ...REQUEST, script: 'x'.repeat(16_385) }],
    ['a timeout over an hour', { ...REQUEST, timeoutSeconds: 3_601 }],
    ['an unknown field', { ...REQUEST, runAs: 'SYSTEM' }],
  ])('rejects %s with 422', async (_case, payload) => {
    const tenant = await createTenant();
    expect((await create(await login(tenant), tenant.deviceId, payload)).statusCode).toBe(422);
  });

  describe('Idempotency-Key', () => {
    it('returns the same command for a retry, without a second audit entry', async () => {
      const tenant = await createTenant();
      const technician = await login(tenant);
      const key = randomUUID();

      const first = await create(technician, tenant.deviceId, REQUEST, key);
      const retry = await create(technician, tenant.deviceId, REQUEST, key);

      expect(first.statusCode).toBe(201);
      expect(retry.statusCode).toBe(200);
      expect(retry.json<CommandResponse>().id).toBe(first.json<CommandResponse>().id);
      expect(await rowCount('commands', tenant.tenantId)).toBe(1);
      expect(await rowCount('audit_log', tenant.tenantId)).toBe(1);
    });

    it('creates exactly one command from simultaneous retries', async () => {
      const tenant = await createTenant();
      const technician = await login(tenant);
      const key = randomUUID();

      const responses = await Promise.all(
        Array.from({ length: 5 }, () => create(technician, tenant.deviceId, REQUEST, key)),
      );

      expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 200, 200, 200, 201]);
      expect(new Set(responses.map((r) => r.json<CommandResponse>().id)).size).toBe(1);
      expect(await rowCount('audit_log', tenant.tenantId)).toBe(1);
    });

    it('answers 409 when the key comes back with a different command', async () => {
      const tenant = await createTenant();
      const technician = await login(tenant);
      const key = randomUUID();
      await create(technician, tenant.deviceId, REQUEST, key);

      const reused = await create(technician, tenant.deviceId, { ...REQUEST, script: 'rm' }, key);

      expect(reused.statusCode).toBe(409);
      expect(await rowCount('commands', tenant.tenantId)).toBe(1);
    });

    it('keeps keys per tenant: the same key in two tenants makes two commands', async () => {
      const a = await createTenant();
      const b = await createTenant();
      const key = randomUUID();

      expect((await create(await login(a), a.deviceId, REQUEST, key)).statusCode).toBe(201);
      expect((await create(await login(b), b.deviceId, REQUEST, key)).statusCode).toBe(201);
    });

    it('rejects a key that is not a UUID', async () => {
      const tenant = await createTenant();
      const response = await create(await login(tenant), tenant.deviceId, REQUEST, 'abc');
      expect(response.statusCode).toBe(422);
    });
  });

  it('lists the device commands newest first, and shows undelivered ones as expired later', async () => {
    const tenant = await createTenant();
    const technician = await login(tenant);
    const started = now;
    const first = (await create(technician, tenant.deviceId)).json<CommandResponse>();
    now = new Date(started.getTime() + 60_000);
    const second = (await create(technician, tenant.deviceId)).json<CommandResponse>();

    const statuses = async () =>
      (await list(technician, tenant.deviceId))
        .json<CommandListResponse>()
        .commands.map(({ id, status }) => ({ id, status }));

    expect(await statuses()).toEqual([
      { id: second.id, status: 'pending' },
      { id: first.id, status: 'pending' },
    ]);
    // Past the first one's expiry only.
    now = new Date(started.getTime() + COMMAND_TTL_MS + 1);
    expect(await statuses()).toEqual([
      { id: second.id, status: 'pending' },
      { id: first.id, status: 'expired' },
    ]);
    now = started;
  });

  it("shows the audit log to admins only, and only their tenant's entries", async () => {
    const mine = await createTenant();
    const theirs = await createTenant();
    await create(await login(theirs), theirs.deviceId);

    const asTechnician = await app.inject({
      url: '/v1/audit-log',
      headers: (await login(mine)).headers,
    });
    expect(asTechnician.statusCode).toBe(403);
    expect(await auditLog(mine)).toEqual([]);
  });

  describe('audit_log is append-only', () => {
    it.each([
      ['UPDATE', `UPDATE audit_log SET details = '{}'`],
      ['DELETE', 'DELETE FROM audit_log'],
      ['TRUNCATE', 'TRUNCATE audit_log'],
    ])('refuses %s, even to the table owner', async (_op, statement) => {
      const tenant = await createTenant();
      await create(await login(tenant), tenant.deviceId);

      // The test pool logs in as the owner, who bypasses grants: only the trigger stops it.
      await expect(pool.query(statement)).rejects.toThrow(/append-only/);
      expect(await rowCount('audit_log', tenant.tenantId)).toBe(1);
    });

    it('refuses UPDATE and DELETE to the app roles by grant, before any trigger', async () => {
      const client = await pool.connect();
      try {
        for (const role of ['beacon_app', 'beacon_system']) {
          for (const statement of [
            'UPDATE audit_log SET details = details',
            'DELETE FROM audit_log',
          ]) {
            await client.query('BEGIN');
            await client.query(`SET LOCAL ROLE ${role}`);
            await expect(client.query(statement)).rejects.toThrow(/permission denied/);
            await client.query('ROLLBACK');
          }
        }
      } finally {
        client.release();
      }
    });
  });
});
