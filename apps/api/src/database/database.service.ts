import { Inject, Injectable, Logger, type OnApplicationShutdown } from '@nestjs/common';
import { sql } from 'drizzle-orm';
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { ENV } from '../config/config.module.js';
import type { Env } from '../config/env.js';

const CONNECT_TIMEOUT_MS = 2_000;
const QUERY_TIMEOUT_MS = 5_000;

export type Transaction = Parameters<Parameters<NodePgDatabase['transaction']>[0]>[0];

/**
 * The only way to query: either as one tenant, or as the system. Postgres row-level security does
 * the filtering (see the enforce_tenant_isolation migration), so a query that forgets a tenant
 * WHERE still sees only one tenant's rows.
 */
@Injectable()
export class DatabaseService implements OnApplicationShutdown {
  private readonly logger = new Logger(DatabaseService.name);
  private readonly pool: pg.Pool;
  private readonly db: NodePgDatabase;

  constructor(@Inject(ENV) env: Env) {
    this.pool = new pg.Pool({
      connectionString: env.DATABASE_URL,
      connectionTimeoutMillis: CONNECT_TIMEOUT_MS,
      query_timeout: QUERY_TIMEOUT_MS,
      // Set when the connection opens, so even a query outside withTenant and asSystem runs as
      // beacon_app and sees no rows. RESET ROLE also returns here, not to the login user.
      options: '-c role=beacon_app',
    });
    this.db = drizzle(this.pool);
    // An idle connection that drops emits 'error'; without a listener Node would exit.
    this.pool.on('error', (error) => {
      this.logger.error({ err: error }, 'Idle Postgres connection failed');
    });
  }

  /** Runs `work` in a transaction that can only see and write rows of `tenantId`. */
  async withTenant<T>(tenantId: string, work: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      // set_config(..., true) is SET LOCAL: it ends with the transaction, so a pooled connection
      // never carries one request's tenant into the next. Unlike SET, it takes a bound parameter.
      await tx.execute(sql`SELECT set_config('beacon.tenant_id', ${tenantId}, true)`);
      return work(tx);
    });
  }

  /**
   * Runs `work` across all tenants. Only for what has no tenant yet (login, device auth,
   * enrollment) or serves many at once (the ingestion worker): search for asSystem to audit them.
   */
  async asSystem<T>(work: (tx: Transaction) => Promise<T>): Promise<T> {
    return this.db.transaction(async (tx) => {
      await tx.execute(sql`SET LOCAL ROLE beacon_system`);
      return work(tx);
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
