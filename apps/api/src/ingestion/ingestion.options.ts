import { hostname } from 'node:os';

export interface IngestionOptions {
  /** Unique per process: Redis tracks which consumer holds which message. */
  consumerName: string;
  /** 500 rows × 8 columns stays far below Postgres's limit of 65,535 query parameters. */
  batchSize: number;
  /** How long one read waits for new messages. Also the longest a shutdown waits for a read. */
  blockMs: number;
  /** A message unacknowledged this long belongs to a consumer that died, and is taken over. */
  claimIdleMs: number;
  /** First wait after a failure. It doubles on each further failure, up to `retryMaxMs`. */
  retryBaseMs: number;
  retryMaxMs: number;
}

export const INGESTION_OPTIONS = Symbol('INGESTION_OPTIONS');

export const defaultIngestionOptions = (): IngestionOptions => ({
  consumerName: `${hostname()}-${String(process.pid)}`,
  batchSize: 500,
  blockMs: 2_000,
  claimIdleMs: 60_000,
  retryBaseMs: 500,
  retryMaxMs: 30_000,
});
