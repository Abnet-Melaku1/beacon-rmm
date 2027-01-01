import { randomUUID } from 'node:crypto';
import {
  type AlertRuleListResponse,
  alertRuleListSchema,
  type AlertRuleResponse,
  type UserRole,
} from '@beacon/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { AccessTokenService } from '../src/auth/access-token.service.js';
import { testEnv } from './support/env.js';
import { startMigratedPostgres, type TestPostgres } from './support/postgres.js';

describe('/v1/alert-rules', () => {
  let postgres: TestPostgres;
  let pool: pg.Pool;
  let app: NestFastifyApplication;
  let tokens: AccessTokenService;

  beforeAll(async () => {
    postgres = await startMigratedPostgres();
    pool = new pg.Pool({ connectionString: postgres.url });
    app = await createApp(testEnv({ DATABASE_URL: postgres.url }));
    await app.init();
    tokens = app.get(AccessTokenService);
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
    await postgres.stop();
  });

  const createTenant = async (): Promise<string> => {
    const id = randomUUID();
    await pool.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [id, 'Acme']);
    return id;
  };

  const authorization = async (tenantId: string, role: UserRole) => {
    const { token } = await tokens.issue({ userId: randomUUID(), tenantId, role });
    return { authorization: `Bearer ${token}` };
  };

  const put = async (tenantId: string, kind: string, body: unknown, role: UserRole = 'admin') =>
    app.inject({
      method: 'PUT',
      url: `/v1/alert-rules/${kind}`,
      headers: await authorization(tenantId, role),
      payload: body as Record<string, unknown>,
    });

  const list = async (tenantId: string, role: UserRole = 'viewer') =>
    app.inject({
      method: 'GET',
      url: '/v1/alert-rules',
      headers: await authorization(tenantId, role),
    });

  it('creates a rule, then replaces it', async () => {
    const tenantId = await createTenant();

    const created = await put(tenantId, 'disk_usage', { threshold: 90, enabled: true });
    const replaced = await put(tenantId, 'disk_usage', { threshold: 85, enabled: false });

    expect(created.statusCode).toBe(200);
    expect(replaced.json<AlertRuleResponse>()).toMatchObject({
      kind: 'disk_usage',
      threshold: 85,
      enabled: false,
    });
    const body = (await list(tenantId)).json<AlertRuleListResponse>();
    expect(alertRuleListSchema.safeParse(body).success).toBe(true);
    expect(body.rules).toHaveLength(1);
  });

  it('lists only the caller tenant rules, sorted by kind', async () => {
    const mine = await createTenant();
    await put(mine, 'disk_usage', { threshold: 90, enabled: true });
    await put(mine, 'device_offline', { threshold: 60, enabled: true });
    await put(await createTenant(), 'disk_usage', { threshold: 50, enabled: true });

    const body = (await list(mine)).json<AlertRuleListResponse>();

    expect(body.rules.map(({ kind, threshold }) => ({ kind, threshold }))).toEqual([
      { kind: 'device_offline', threshold: 60 },
      { kind: 'disk_usage', threshold: 90 },
    ]);
  });

  it.each([
    [
      'a threshold outside the range for its kind',
      'device_offline',
      { threshold: 10, enabled: true },
    ],
    ['a fractional threshold', 'disk_usage', { threshold: 90.5, enabled: true }],
    ['an unknown field', 'disk_usage', { threshold: 90, enabled: true, severity: 'high' }],
    ['an unknown kind', 'cpu_usage', { threshold: 90, enabled: true }],
  ])('rejects %s with 422', async (_case, kind, body) => {
    const response = await put(await createTenant(), kind, body);

    expect(response.statusCode).toBe(422);
  });

  it('lets only admins and owners change rules', async () => {
    const tenantId = await createTenant();
    const rule = { threshold: 90, enabled: true };

    expect((await put(tenantId, 'disk_usage', rule, 'technician')).statusCode).toBe(403);
    expect((await put(tenantId, 'disk_usage', rule, 'owner')).statusCode).toBe(200);
  });

  it('audits every change, a repeated one too, with the values set', async () => {
    const tenantId = await createTenant();
    await put(tenantId, 'disk_usage', { threshold: 90, enabled: true });
    await put(tenantId, 'disk_usage', { threshold: 90, enabled: true });
    await put(tenantId, 'disk_usage', { threshold: 80, enabled: false }, 'technician');

    const { rows } = await pool.query<{ action: string; details: unknown }>(
      'SELECT action, details FROM audit_log WHERE tenant_id = $1 ORDER BY at, id',
      [tenantId],
    );
    // The refused technician's attempt changed nothing, so it isn't an audited action.
    expect(rows).toEqual([
      {
        action: 'alert_rule.changed',
        details: { kind: 'disk_usage', threshold: 90, enabled: true },
      },
      {
        action: 'alert_rule.changed',
        details: { kind: 'disk_usage', threshold: 90, enabled: true },
      },
    ]);
  });

  it('requires a login', async () => {
    expect((await app.inject({ method: 'GET', url: '/v1/alert-rules' })).statusCode).toBe(401);
  });
});
