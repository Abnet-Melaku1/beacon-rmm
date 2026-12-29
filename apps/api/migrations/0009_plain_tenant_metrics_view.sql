-- tenant_metrics without security_barrier. The barrier kept the planner from turning "newest row
-- of a device" (ORDER BY received_at DESC LIMIT 1) into one backward index step on the newest
-- chunk: it read every row of the device in every chunk and sorted them, up to ~60,000 per device
-- on each device-list request at the target load.
--
-- What the barrier added: a caller's condition can't run before the tenant filter, so a leaky
-- function can't leak another tenant's values. That needs SQL written by an attacker; every query
-- here is parameterized, and beacon_app still can't read the table itself. The rollup views keep
-- the barrier: their range queries plan the same either way. See ADR-0008.
ALTER VIEW tenant_metrics RESET (security_barrier);
