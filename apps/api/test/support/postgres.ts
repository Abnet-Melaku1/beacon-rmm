import { drizzle } from 'drizzle-orm/node-postgres';
import { migrate } from 'drizzle-orm/node-postgres/migrator';
import pg from 'pg';
import { GenericContainer, Wait } from 'testcontainers';

export interface TestPostgres {
  url: string;
  stop: () => Promise<void>;
}

/** Applies the same migration files production runs, so a broken migration fails here first. */
export async function startMigratedPostgres(): Promise<TestPostgres> {
  const container = await new GenericContainer('timescale/timescaledb:2.32.3-pg18')
    .withEnvironment({ POSTGRES_PASSWORD: 'test' })
    .withExposedPorts(5432)
    // Logged twice: once by the temporary init server, then by the real one.
    .withWaitStrategy(Wait.forLogMessage('database system is ready to accept connections', 2))
    .start();
  const url = `postgres://postgres:test@${container.getHost()}:${String(container.getMappedPort(5432))}/postgres`;

  const pool = new pg.Pool({ connectionString: url });
  await migrate(drizzle(pool), { migrationsFolder: 'migrations' });
  await pool.end();

  return {
    url,
    stop: async () => {
      await container.stop();
    },
  };
}
