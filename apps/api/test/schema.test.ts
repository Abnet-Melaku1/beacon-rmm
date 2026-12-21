import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { GenericContainer, type StartedTestContainer, Wait } from 'testcontainers';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

// https://www.postgresql.org/docs/18/errcodes-appendix.html
const FOREIGN_KEY_VIOLATION = { code: '23503' };
const CHECK_VIOLATION = { code: '23514' };

describe('database schema', () => {
  let container: StartedTestContainer;
  let pool: pg.Pool;

  beforeAll(async () => {
    container = await new GenericContainer('timescale/timescaledb:2.32.3-pg18')
      .withEnvironment({ POSTGRES_PASSWORD: 'test' })
      .withExposedPorts(5432)
      .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
      .start();
    pool = new pg.Pool({
      host: container.getHost(),
      port: container.getMappedPort(5432),
      user: 'postgres',
      password: 'test',
      database: 'postgres',
    });
    // The same files production runs, so a broken migration fails here first.
    await migrate(drizzle(pool), { migrationsFolder: 'migrations' });
  });

  afterAll(async () => {
    await pool.end();
    await container.stop();
  });

  async function insertReturningId(query: string, values: unknown[]): Promise<string> {
    const { rows } = await pool.query<{ id: string }>(`${query} RETURNING id`, values);
    const id = rows[0]?.id;
    if (id === undefined) throw new Error('insert returned no id');
    return id;
  }

  const createTenant = () => insertReturningId('INSERT INTO tenants (name) VALUES ($1)', ['Acme']);

  const createDevice = (tenantId: string, os = 'linux', hostname = 'web-01') =>
    insertReturningId('INSERT INTO devices (tenant_id, hostname, os) VALUES ($1, $2, $3)', [
      tenantId,
      hostname,
      os,
    ]);

  it('generates UUIDv7 ids', async () => {
    expect(await createTenant()).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7/);
  });

  it('rejects a device whose tenant does not exist', async () => {
    await expect(createDevice('01890000-0000-7000-8000-000000000000')).rejects.toMatchObject(
      FOREIGN_KEY_VIOLATION,
    );
  });

  it('rejects an unsupported operating system and an empty hostname', async () => {
    const tenantId = await createTenant();

    await expect(createDevice(tenantId, 'beos')).rejects.toMatchObject(CHECK_VIOLATION);
    await expect(createDevice(tenantId, 'linux', '')).rejects.toMatchObject(CHECK_VIOLATION);
  });
});
