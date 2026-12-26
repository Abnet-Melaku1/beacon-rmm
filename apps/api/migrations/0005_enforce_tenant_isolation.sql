-- Row-level security: Postgres itself filters every query to one tenant, so a repository that
-- forgets a WHERE returns no rows instead of another tenant's rows. See ADR-0004.
--
-- beacon_app    what the API runs as. Sees only the tenant named in beacon.tenant_id, and nothing
--               when it is not set.
-- beacon_system for the few cross-tenant paths: login, device auth, enrollment, the ingestion
--               worker. Code switches to it explicitly with SET LOCAL ROLE.

-- Roles belong to the whole server, not one database, so another database may have made them.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'beacon_app') THEN
    CREATE ROLE beacon_app NOLOGIN;
  END IF;
  IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = 'beacon_system') THEN
    CREATE ROLE beacon_system NOLOGIN;
  END IF;
END $$;
--> statement-breakpoint
-- INHERIT FALSE: beacon_app may switch to beacon_system, but does not hold its rights meanwhile.
-- A policy applies to a role's members too, so an inheriting member would see every tenant.
GRANT beacon_system TO beacon_app WITH INHERIT FALSE;
--> statement-breakpoint
GRANT USAGE ON SCHEMA public TO beacon_app, beacon_system;
--> statement-breakpoint
-- No ALTER DEFAULT PRIVILEGES: a new table stays closed to the app until its migration grants
-- access, and that is where its policies get written too.
GRANT SELECT, INSERT, UPDATE, DELETE
  ON TABLE tenants, devices, enrollment_tokens, users, metrics
  TO beacon_app, beacon_system;
--> statement-breakpoint
-- Only reached before anyone is logged in, so only the system role needs it.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE refresh_tokens TO beacon_system;
--> statement-breakpoint
-- An unset beacon.tenant_id reads as NULL, and the policies compare with =, so it matches no row.
-- NULLIF: after a transaction that used SET LOCAL ends, the setting is '' rather than missing.
CREATE FUNCTION current_tenant_id() RETURNS uuid
  LANGUAGE sql STABLE
  AS $$ SELECT NULLIF(current_setting('beacon.tenant_id', true), '')::uuid $$;
--> statement-breakpoint
-- FORCE also applies the policies to the tables' owner, unless it is a superuser.
ALTER TABLE tenants ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE tenants FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE devices ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE devices FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE enrollment_tokens ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE enrollment_tokens FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE users ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE users FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE refresh_tokens ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE refresh_tokens FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- Timescale does not copy RLS to the chunks; queries through the hypertable still get filtered.
ALTER TABLE metrics ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE metrics FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
-- USING without WITH CHECK applies to written rows too: no inserting into another tenant.
CREATE POLICY tenant_isolation ON tenants TO beacon_app USING (id = current_tenant_id());
--> statement-breakpoint
CREATE POLICY tenant_isolation ON devices TO beacon_app USING (tenant_id = current_tenant_id());
--> statement-breakpoint
CREATE POLICY tenant_isolation ON enrollment_tokens TO beacon_app
  USING (tenant_id = current_tenant_id());
--> statement-breakpoint
CREATE POLICY tenant_isolation ON users TO beacon_app USING (tenant_id = current_tenant_id());
--> statement-breakpoint
CREATE POLICY tenant_isolation ON metrics TO beacon_app USING (tenant_id = current_tenant_id());
--> statement-breakpoint
CREATE POLICY system_access ON tenants TO beacon_system USING (true);
--> statement-breakpoint
CREATE POLICY system_access ON devices TO beacon_system USING (true);
--> statement-breakpoint
CREATE POLICY system_access ON enrollment_tokens TO beacon_system USING (true);
--> statement-breakpoint
CREATE POLICY system_access ON users TO beacon_system USING (true);
--> statement-breakpoint
CREATE POLICY system_access ON refresh_tokens TO beacon_system USING (true);
--> statement-breakpoint
CREATE POLICY system_access ON metrics TO beacon_system USING (true);
