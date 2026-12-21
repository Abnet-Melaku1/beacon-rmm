import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { ENV } from '../config/config.module.js';
import type { Env } from '../config/env.js';

const CONNECT_TIMEOUT_MS = 2_000;
const QUERY_TIMEOUT_MS = 5_000;

@Injectable()
export class DatabaseService implements OnApplicationShutdown {
  private readonly logger = new Logger(DatabaseService.name);
  private readonly pool: pg.Pool;
  readonly db: NodePgDatabase;

  constructor(@Inject(ENV) env: Env) {
    this.pool = new pg.Pool({
      connectionString: env.DATABASE_URL,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      query_timeout: QUERY_TIMEOUT_MS,
    });
    this.db = drizzle(this.pool);
    // An idle connection that drops emits 'error'; without a listener Node would exit.
    this.pool.on('error', (error) => {
      this.logger.error({ err: error }, 'Idle Postgres connection failed');
    });
  }

  async ping(): Promise<void> {
    await this.pool.query('SELECT 1');
  }

  // Runs after the HTTP server has closed, so in-flight requests can still use the pool.
  async onApplicationShutdown(): Promise<void> {
    await this.pool.end();
  }
}
