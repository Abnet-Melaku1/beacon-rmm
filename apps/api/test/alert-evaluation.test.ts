import { randomUUID } from 'node:crypto';
import { Logger } from '@nestjs/common';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { AlertEvaluationRepository } from '../src/alerts/evaluation/alert-evaluation.repository.js';
import { AlertEvaluator } from '../src/alerts/evaluation/alert-evaluator.js';
import { DatabaseService } from '../src/database/database.service.js';
import type { Clock } from '../src/time/clock.js';
import { testEnv } from './support/env.js';
import { startMigratedPostgres, type TestPostgres } from './support/postgres.js';

const NOW = new Date('2026-06-01T12:00:00.000Z');
const minutesAgo = (minutes: number) => new Date(NOW.getTime() - minutes * 60_000);
const OPTIONS = {
  diskIntervalMs: 3_600_000,
  maxMetricAgeMs: 5 * 60_000,
  offlineIntervalMs: 3_600_000,
};

describe('AlertEvaluator', () => {
  const clock: Clock = { now: () => NOW };
  let postgres: TestPostgres;
  let pool: pg.Pool;
  let database: DatabaseService;
  let repository: AlertEvaluationRepository;

  beforeAll(async () => {
    // Outside a Nest app, Logger writes to the console; the tests check the return values instead.
    Logger.overrideLogger(false);
    postgres = await startMigratedPostgres();
    pool = new pg.Pool({ connectionString: postgres.url });
    database = new DatabaseService(testEnv({ DATABASE_URL: postgres.url }));
    repository = new AlertEvaluationRepository(database);
  });

  afterAll(async () => {
    await database.onApplicationShutdown();
    await pool.end();
    await postgres.stop();
  });

  // Not started: each test calls evaluate() itself, so nothing runs on a timer behind its back.
  const evaluator = () => new AlertEvaluator(repository, clock, OPTIONS);

  const createTenant = async (diskRule?: { threshold: number; enabled?: boolean }) => {
    const tenantId = randomUUID();
    await pool.query('INSERT INTO tenants (id, name) VALUES ($1, $2)', [tenantId, 'Acme']);
    if (diskRule !== undefined) {
      await pool.query(
        `INSERT INTO alert_rules (tenant_id, kind, threshold, enabled)
         VALUES ($1, 'disk_usage', $2, $3)`,
        [tenantId, diskRule.threshold, diskRule.enabled ?? true],
      );
    }
    return tenantId;
  };

  /** A device with one metrics row per reading: [minutes ago, percent of disk used]. */
  const createDevice = async (
    tenantId: string,
    ...readings: [minutesAgo: number, percent: number][]
  ) => {
    const { rows } = await pool.query<{ id: string }>(
      `INSERT INTO devices (tenant_id, hostname, os, credential_hash)
       VALUES ($1, 'host', 'linux', encode(sha256(gen_random_uuid()::text::bytea), 'hex'))
       RETURNING id`,
      [tenantId],
    );
    const deviceId = rows[0]?.id ?? '';
    for (const [ago, percent] of readings) {
      await pool.query(
        `INSERT INTO metrics (tenant_id, device_id, received_at, cpu_percent, memory_used_bytes,
           memory_total_bytes, disk_used_bytes, disk_total_bytes)
         VALUES ($1, $2, $3, 1, 1, 2, $4, 1000)`,
        [tenantId, deviceId, minutesAgo(ago), percent * 10],
      );
    }
    return deviceId;
  };

  const openedFor = async (tenantId: string) =>
    (await evaluator().evaluate()).filter((alert) => alert.tenantId === tenantId);

  it('opens an alert for a disk above the threshold, and only above it', async () => {
    const tenantId = await createTenant({ threshold: 90 });
    const full = await createDevice(tenantId, [1, 93.5]);
    await createDevice(tenantId, [1, 90]);

    expect(await openedFor(tenantId)).toEqual([
      { id: expect.any(String) as string, tenantId, deviceId: full, observedValue: 93.5 },
    ]);
    const { rows } = await pool.query('SELECT status, opened_at FROM alerts WHERE device_id = $1', [
      full,
    ]);
    expect(rows).toEqual([{ status: 'open', opened_at: NOW }]);
  });

  it('does not open a second alert while one is active, but does after it is resolved', async () => {
    const tenantId = await createTenant({ threshold: 90 });
    const deviceId = await createDevice(tenantId, [1, 95]);
    expect(await openedFor(tenantId)).toHaveLength(1);

    expect(await openedFor(tenantId)).toEqual([]);

    await pool.query(
      "UPDATE alerts SET status = 'resolved', resolved_at = now() WHERE device_id = $1",
      [deviceId],
    );
    expect(await openedFor(tenantId)).toHaveLength(1);
  });

  it('uses only the newest metrics', async () => {
    const tenantId = await createTenant({ threshold: 90 });
    await createDevice(tenantId, [3, 99], [1, 50]);

    expect(await openedFor(tenantId)).toEqual([]);
  });

  it('ignores metrics older than the freshness limit', async () => {
    const tenantId = await createTenant({ threshold: 90 });
    await createDevice(tenantId, [6, 99]);

    expect(await openedFor(tenantId)).toEqual([]);
  });

  it('ignores disabled rules and tenants without a disk rule', async () => {
    const disabled = await createTenant({ threshold: 90, enabled: false });
    const withoutRule = await createTenant();
    await createDevice(disabled, [1, 99]);
    await createDevice(withoutRule, [1, 99]);

    expect(await openedFor(disabled)).toEqual([]);
    expect(await openedFor(withoutRule)).toEqual([]);
  });

  it("applies each tenant's own threshold to its own devices", async () => {
    const strict = await createTenant({ threshold: 80 });
    const relaxed = await createTenant({ threshold: 95 });
    await createDevice(strict, [1, 90]);
    await createDevice(relaxed, [1, 90]);

    const opened = await evaluator().evaluate();

    expect(opened.filter((alert) => alert.tenantId === strict)).toHaveLength(1);
    expect(opened.filter((alert) => alert.tenantId === relaxed)).toEqual([]);
  });

  it('evaluates on a timer once started, and stops on shutdown', async () => {
    const tenantId = await createTenant({ threshold: 90 });
    const deviceId = await createDevice(tenantId, [1, 99]);
    const running = new AlertEvaluator(repository, clock, { ...OPTIONS, diskIntervalMs: 20 });

    running.onApplicationBootstrap();
    await vi.waitFor(async () => {
      const { rows } = await pool.query('SELECT 1 FROM alerts WHERE device_id = $1', [deviceId]);
      expect(rows).toHaveLength(1);
    });
    await running.beforeApplicationShutdown();
  });
});
