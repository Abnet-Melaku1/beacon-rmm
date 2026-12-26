import { randomBytes } from 'node:crypto';
import { sql } from 'drizzle-orm';
import pg from 'pg';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DatabaseService } from '../src/database/database.service.js';
import { devices, tenants } from '../src/database/schema.js';
import { testEnv } from './support/env.js';
import { startMigratedPostgres, type TestPostgres } from './support/postgres.js';

describe('DatabaseService', () => {
  let postgres: TestPostgres;
  let owner: pg.Pool;
  let database: DatabaseService;
  let tenantA: string;
  let tenantB: string;

  beforeAll(async () => {
    postgres = await startMigratedPostgres();
    owner = new pg.Pool({ connectionString: postgres.url });
    // Logs in as the superuser, like local development does; the role setting still applies.
    database = new DatabaseService(testEnv({ DATABASE_URL: postgres.url }));
    tenantA = await createTenantWithDevice();
    tenantB = await createTenantWithDevice();
  });

  afterAll(async () => {
    await database.onApplicationShutdown();
    await owner.end();
    await postgres.stop();
  });

  async function createTenantWithDevice(): Promise<string> {
    const { rows } = await owner.query<{ id: string }>(
      "INSERT INTO tenants (name) VALUES ('t') RETURNING id",
    );
    const tenantId = rows[0]?.id ?? '';
    await owner.query(
      `INSERT INTO devices (tenant_id, hostname, os, credential_hash) VALUES ($1, 'h', 'linux', $2)`,
      [tenantId, randomBytes(32).toString('hex')],
    );
    return tenantId;
  }

  const currentRole = sql<{ role: string }>`SELECT current_user AS role`;

  it('runs withTenant as the app role, seeing one tenant', async () => {
    const result = await database.withTenant(tenantA, async (tx) => ({
      role: (await tx.execute(currentRole)).rows,
      tenants: await tx.selectDistinct({ id: devices.tenantId }).from(devices),
    }));

    expect(result).toEqual({ role: [{ role: 'beacon_app' }], tenants: [{ id: tenantA }] });
  });

  it("rejects a write to another tenant's rows and rolls the transaction back", async () => {
    await expect(
      database.withTenant(tenantA, async (tx) => {
        await tx.update(tenants).set({ name: 'renamed' });
        await tx.insert(devices).values({
          tenantId: tenantB,
          hostname: 'intruder',
          os: 'linux',
          credentialHash: randomBytes(32).toString('hex'),
        });
      }),
    ).rejects.toMatchObject({ cause: { code: '42501' } });

    const { rows } = await owner.query("SELECT 1 FROM tenants WHERE name = 'renamed'");
    expect(rows).toEqual([]);
  });

  it('runs asSystem as the system role, seeing every tenant', async () => {
    const result = await database.asSystem(async (tx) => ({
      role: (await tx.execute(currentRole)).rows,
      tenants: await tx.selectDistinct({ id: devices.tenantId }).from(devices),
    }));

    expect(result.role).toEqual([{ role: 'beacon_system' }]);
    expect(result.tenants).toEqual(expect.arrayContaining([{ id: tenantA }, { id: tenantB }]));
  });
});
