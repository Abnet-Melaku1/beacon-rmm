import { randomUUID } from 'node:crypto';
import {
  type AlertListResponse,
  alertListSchema,
  type AlertResponse,
  type UserRole,
} from '@beacon/shared';
import type { NestFastifyApplication } from '@nestjs/platform-fastify';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ALERT_LIST_LIMIT } from '../src/alerts/alerts.controller.js';
import { createApp } from '../src/app.js';
import { AccessTokenService } from '../src/auth/access-token.service.js';
import type { Clock } from '../src/time/clock.js';
import { testEnv } from './support/env.js';
import { startMigratedPostgres, type TestPostgres } from './support/postgres.js';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const PASSWORD_HASH = '$argon2id$v=19$m=19456,t=2,p=1$c2FsdA$aGFzaA';

describe('/v1/alerts', () => {
  const clock: Clock = { now: () => NOW };
  let postgres: TestPostgres;
  let pool: pg.Pool;
  let app: NestFastifyApplication;
  let tokens: AccessTokenService;

  beforeAll(async () => {
    postgres = await startMigratedPostgres();
    pool = new pg.Pool({ connectionString: postgres.url });
    app = await createApp(testEnv({ DATABASE_URL: postgres.url }), { clock });
    await app.init();
    tokens = app.get(AccessTokenService);
  });

  afterAll(async () => {
    await app.close();
    await pool.end();
    await postgres.stop();
  });

  const one = async <T>(query: string, values: unknown[]): Promise<T> => {
    const { rows } = await pool.query<T & pg.QueryResultRow>(query, values);
    if (rows[0] === undefined) throw new Error('query returned no row');
    return rows[0];
  };

  /** A tenant with a disk rule and one device. */
  const createTenant = async () => {
    const tenantId = randomUUID();
    await pool.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [tenantId, 'Acme']);
    const rule = await one<{ id: string }>(
      `INSERT INTO alert_rules (tenant_id, kind, threshold) VALUES ($1, 'disk_usage', 90)
       RETURNING id`,
      [tenantId],
    );
    const device = await one<{ id: string }>(
      `INSERT INTO devices (tenant_id, hostname, os, credential_hash)
       VALUES ($1, 'web-01', 'linux', encode(sha256(gen_random_uuid()::text::bytea), 'hex'))
       RETURNING id`,
      [tenantId],
    );
    return { tenantId, ruleId: rule.id, deviceId: device.id };
  };

  type Tenant = Awaited<ReturnType<typeof createTenant>>;

  /** Inserted directly: these tests are about the lifecycle, not about how alerts open. */
  const createAlert = async (
    { tenantId, ruleId }: Tenant,
    { openedMinutesAgo = 1, resolved = false } = {},
  ) => {
    // Each alert on its own device: only one active alert per rule and device is allowed.
    const device = await one<{ id: string }>(
      `INSERT INTO devices (tenant_id, hostname, os, credential_hash)
       VALUES ($1, 'host', 'linux', encode(sha256(gen_random_uuid()::text::bytea), 'hex'))
       RETURNING id`,
      [tenantId],
    );
    const alert = await one<{ id: string }>(
      `INSERT INTO alerts (tenant_id, rule_id, device_id, status, observed_value, opened_at,
         resolved_at)
       VALUES ($1, $2, $3, CASE WHEN $5 THEN 'resolved' ELSE 'open' END, 95, $4,
         CASE WHEN $5 THEN $4::timestamptz END)
       RETURNING id`,
      [tenantId, ruleId, device.id, minutesAgo(openedMinutesAgo), resolved],
    );
    return alert.id;
  };

  const login = async (tenantId: string, role: UserRole = 'technician') => {
    const email = `${randomUUID()}@example.com`;
    const user = await one<{ id: string }>(
      `INSERT INTO users (tenant_id, email, password_hash, role) VALUES ($1, $2, $3, $4)
       RETURNING id`,
      [tenantId, email, PASSWORD_HASH, role],
    );
    const { token } = await tokens.issue({ userId: user.id, tenantId, role });
    return { email, headers: { authorization: `Bearer ${token}` } };
  };

  type Session = Awaited<ReturnType<typeof login>>;

  const list = (session: Session, state?: string) =>
    app.inject({
      method: 'GET',
      url: state === undefined ? '/v1/alerts' : `/v1/alerts?state=${state}`,
      headers: session.headers,
    });

  const act = (session: Session, alertId: string, action: 'acknowledge' | 'resolve') =>
    app.inject({
      method: 'POST',
      url: `/v1/alerts/${alertId}/${action}`,
      headers: session.headers,
    });

  it('lists active alerts newest first, and resolved ones on request', async () => {
    const tenant = await createTenant();
    const older = await createAlert(tenant, { openedMinutesAgo: 10 });
    const newer = await createAlert(tenant, { openedMinutesAgo: 2 });
    const resolved = await createAlert(tenant, { resolved: true });
    const session = await login(tenant.tenantId, 'viewer');

    const active = (await list(session)).json<AlertListResponse>();
    const closed = (await list(session, 'resolved')).json<AlertListResponse>();

    expect(alertListSchema.safeParse(active).success).toBe(true);
    expect(active.alerts.map((alert) => alert.id)).toEqual([newer, older]);
    expect(active.alerts[0]).toMatchObject({
      kind: 'disk_usage',
      status: 'open',
      device: { hostname: 'host' },
      observedValue: 95,
      openedAt: minutesAgo(2).toISOString(),
      acknowledgedBy: null,
    });
    expect(closed.alerts.map((alert) => alert.id)).toEqual([resolved]);
  });

  it("never shows or changes another tenant's alerts", async () => {
    const mine = await createTenant();
    const theirAlert = await createAlert(await createTenant());
    const session = await login(mine.tenantId);

    expect((await list(session)).json<AlertListResponse>().alerts).toEqual([]);
    expect((await act(session, theirAlert, 'acknowledge')).statusCode).toBe(404);
    expect((await act(session, theirAlert, 'resolve')).statusCode).toBe(404);
  });

  it('acknowledges once; acknowledging again returns the same alert', async () => {
    const tenant = await createTenant();
    const alertId = await createAlert(tenant);
    const first = await login(tenant.tenantId);
    const second = await login(tenant.tenantId);

    const acknowledged = await act(first, alertId, 'acknowledge');
    const again = await act(second, alertId, 'acknowledge');

    expect(acknowledged.statusCode).toBe(200);
    expect(acknowledged.json<AlertResponse>()).toMatchObject({
      status: 'acknowledged',
      acknowledgedAt: NOW.toISOString(),
      acknowledgedBy: first.email,
    });
    expect(again.statusCode).toBe(200);
    expect(again.json<AlertResponse>()).toEqual(acknowledged.json<AlertResponse>());
  });

  it('resolves an acknowledged alert, and resolving again changes nothing', async () => {
    const tenant = await createTenant();
    const alertId = await createAlert(tenant);
    const session = await login(tenant.tenantId);
    await act(session, alertId, 'acknowledge');

    const resolved = await act(session, alertId, 'resolve');
    const again = await act(await login(tenant.tenantId), alertId, 'resolve');

    expect(resolved.json<AlertResponse>()).toMatchObject({
      status: 'resolved',
      acknowledgedBy: session.email,
      resolvedAt: NOW.toISOString(),
      resolvedBy: session.email,
    });
    expect(again.statusCode).toBe(200);
    expect(again.json<AlertResponse>()).toEqual(resolved.json<AlertResponse>());
  });

  it('refuses to acknowledge a resolved alert', async () => {
    const tenant = await createTenant();
    const alertId = await createAlert(tenant, { resolved: true });

    const response = await act(await login(tenant.tenantId), alertId, 'acknowledge');

    expect(response.statusCode).toBe(409);
  });

  it('lets viewers read alerts but not act on them', async () => {
    const tenant = await createTenant();
    const alertId = await createAlert(tenant);
    const viewer = await login(tenant.tenantId, 'viewer');

    expect((await list(viewer)).statusCode).toBe(200);
    expect((await act(viewer, alertId, 'acknowledge')).statusCode).toBe(403);
    expect((await act(viewer, alertId, 'resolve')).statusCode).toBe(403);
  });

  it('answers 404 for an unknown alert and 422 for a malformed id or state', async () => {
    const tenant = await createTenant();
    const session = await login(tenant.tenantId);

    expect((await act(session, randomUUID(), 'acknowledge')).statusCode).toBe(404);
    expect((await act(session, 'not-a-uuid', 'acknowledge')).statusCode).toBe(422);
    expect((await list(session, 'everything')).statusCode).toBe(422);
  });

  it('returns at most the limit, and says there are more', async () => {
    const { tenantId, ruleId } = await createTenant();
    await pool.query(
      `WITH new_devices AS (
         INSERT INTO devices (tenant_id, hostname, os, credential_hash)
         SELECT $1, 'host', 'linux', encode(sha256(gen_random_uuid()::text::bytea), 'hex')
         FROM generate_series(1, $3)
         RETURNING id
       )
       INSERT INTO alerts (tenant_id, rule_id, device_id, observed_value, opened_at)
       SELECT $1, $2, id, 95, now() FROM new_devices`,
      [tenantId, ruleId, ALERT_LIST_LIMIT + 1],
    );

    const body = (await list(await login(tenantId, 'viewer'))).json<AlertListResponse>();

    expect(body.alerts).toHaveLength(ALERT_LIST_LIMIT);
    expect(body.truncated).toBe(true);
  });
});
