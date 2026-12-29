-- Rollups and retention for metrics. See ADR-0008.
--
-- Timescale refuses continuous aggregates on a hypertable with row-level security, and doesn't
-- support RLS on the aggregates themselves. So the metrics objects get tenant isolation another
-- way: beacon_app loses all access to them, and reads only through security-barrier views that
-- filter on current_tenant_id(). Still fail-closed: no tenant set, no rows. The views run with
-- their owner's rights, so the app never needs a grant on the objects underneath.

DROP POLICY tenant_isolation ON metrics;
--> statement-breakpoint
DROP POLICY system_access ON metrics;
--> statement-breakpoint
ALTER TABLE metrics NO FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE metrics DISABLE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Chunks copy the hypertable's grants when created. Existing ones need the revoke too, or the app
-- could still read a chunk by name.
REVOKE ALL ON TABLE metrics FROM beacon_app;
--> statement-breakpoint
DO $$
DECLARE
  chunk regclass;
BEGIN
  FOR chunk IN SELECT show_chunks('metrics') LOOP
    EXECUTE format('REVOKE ALL ON TABLE %s FROM beacon_app', chunk);
  END LOOP;
END $$;
--> statement-breakpoint
-- One row per device and minute. Averages for the chart line, maxima so a short spike stays
-- visible after averaging. Totals rarely change, so their maximum stands for the minute.
-- materialized_only = false: a query also aggregates the newest raw rows not materialized yet,
-- so charts are current to the last heartbeat. WITH NO DATA: the refresh policy fills it.
CREATE MATERIALIZED VIEW metrics_1m
WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
SELECT
  tenant_id,
  device_id,
  time_bucket(INTERVAL '1 minute', received_at) AS bucket,
  avg(cpu_percent)::double precision AS cpu_avg,
  max(cpu_percent)::double precision AS cpu_max,
  avg(memory_used_bytes)::double precision AS memory_used_avg,
  max(memory_total_bytes) AS memory_total_max,
  avg(disk_used_bytes)::double precision AS disk_used_avg,
  max(disk_total_bytes) AS disk_total_max,
  count(*) AS samples
FROM metrics
GROUP BY tenant_id, device_id, bucket
WITH NO DATA;
--> statement-breakpoint
-- Built from metrics_1m, not from raw rows: 60 rows per device-hour instead of 360. Averages are
-- weighted by sample count, so a minute with one heartbeat doesn't count as much as a full one.
CREATE MATERIALIZED VIEW metrics_1h
WITH (timescaledb.continuous, timescaledb.materialized_only = false) AS
SELECT
  tenant_id,
  device_id,
  time_bucket(INTERVAL '1 hour', bucket) AS bucket,
  sum(cpu_avg * samples) / sum(samples) AS cpu_avg,
  max(cpu_max) AS cpu_max,
  sum(memory_used_avg * samples) / sum(samples) AS memory_used_avg,
  max(memory_total_max) AS memory_total_max,
  sum(disk_used_avg * samples) / sum(samples) AS disk_used_avg,
  max(disk_total_max) AS disk_total_max,
  sum(samples)::bigint AS samples
FROM metrics_1m
GROUP BY tenant_id, device_id, time_bucket(INTERVAL '1 hour', bucket)
WITH NO DATA;
--> statement-breakpoint
-- Refresh windows stay well inside the retention of what they read, or a refresh would see
-- dropped rows as missing and erase buckets that were already correct.
SELECT add_continuous_aggregate_policy('metrics_1m',
  start_offset => INTERVAL '3 hours',
  end_offset => INTERVAL '1 minute',
  schedule_interval => INTERVAL '1 minute');
--> statement-breakpoint
SELECT add_continuous_aggregate_policy('metrics_1h',
  start_offset => INTERVAL '3 days',
  end_offset => INTERVAL '1 hour',
  schedule_interval => INTERVAL '30 minutes');
--> statement-breakpoint
-- Raw rows: 7 days (~600M rows at the target load). Minutes: 30 days. Hours: a year.
-- Retention drops whole chunks, which is far cheaper than DELETE.
SELECT add_retention_policy('metrics', INTERVAL '7 days');
--> statement-breakpoint
SELECT add_retention_policy('metrics_1m', INTERVAL '30 days');
--> statement-breakpoint
SELECT add_retention_policy('metrics_1h', INTERVAL '365 days');
--> statement-breakpoint
-- security_barrier: the tenant filter is applied before any condition from the caller, so a
-- caller's function can never see another tenant's row. Plain comparisons still reach the indexes.
CREATE VIEW tenant_metrics WITH (security_barrier) AS
  SELECT * FROM metrics WHERE tenant_id = current_tenant_id();
--> statement-breakpoint
CREATE VIEW tenant_metrics_1m WITH (security_barrier) AS
  SELECT * FROM metrics_1m WHERE tenant_id = current_tenant_id();
--> statement-breakpoint
CREATE VIEW tenant_metrics_1h WITH (security_barrier) AS
  SELECT * FROM metrics_1h WHERE tenant_id = current_tenant_id();
--> statement-breakpoint
GRANT SELECT ON tenant_metrics, tenant_metrics_1m, tenant_metrics_1h TO beacon_app;
