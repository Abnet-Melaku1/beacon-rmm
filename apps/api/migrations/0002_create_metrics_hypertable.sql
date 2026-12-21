CREATE EXTENSION IF NOT EXISTS timescaledb;
--> statement-breakpoint
-- One chunk per day (~86M rows at the target load) keeps the active indexes small, and lets
-- retention drop a whole day at once instead of deleting rows.
-- No default time index: the primary key already covers per-device queries, and each extra index
-- slows down every insert.
SELECT create_hypertable(
  'metrics',
  by_range('received_at', INTERVAL '1 day'),
  create_default_indexes => false
);
