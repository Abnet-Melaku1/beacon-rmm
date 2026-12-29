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
  // Timescale's background jobs (retention, rollup refresh) would otherwise run at random moments
  // and drop or change test data, e.g. rows dated by a fixed test clock months ago. A test that
  // needs one runs it explicitly with CALL run_job(...) or refresh_continuous_aggregate(...).
  await pool.query(
    "SELECT alter_job(job_id, scheduled => false) FROM timescaledb_information.jobs WHERE proc_schema = '_timescaledb_functions' AND proc_name LIKE 'policy_%'",
  );
  await pool.end();

  return {
    url,
    stop: async () => {
      await container.stop();
    },
  };
}
