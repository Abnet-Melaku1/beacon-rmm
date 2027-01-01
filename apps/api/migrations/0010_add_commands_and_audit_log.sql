CREATE TABLE "audit_log" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"action" text NOT NULL,
	"actor_user_id" uuid,
	"target_id" uuid NOT NULL,
	"details" jsonb NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "audit_log_action_known" CHECK ("audit_log"."action" IN ('command.created'))
);
--> statement-breakpoint
CREATE TABLE "commands" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"requested_by" uuid NOT NULL,
	"shell" text NOT NULL,
	"script" text NOT NULL,
	"timeout_seconds" integer NOT NULL,
	"status" text DEFAULT 'pending' NOT NULL,
	"idempotency_key" uuid,
	"created_at" timestamp with time zone NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	CONSTRAINT "commands_shell_known" CHECK ("commands"."shell" IN ('powershell', 'cmd', 'bash', 'sh')),
	CONSTRAINT "commands_status_known" CHECK ("commands"."status" IN ('pending', 'sent', 'succeeded', 'failed', 'timed_out')),
	CONSTRAINT "commands_script_length" CHECK (char_length("commands"."script") BETWEEN 1 AND 16384),
	CONSTRAINT "commands_timeout_range" CHECK ("commands"."timeout_seconds" BETWEEN 1 AND 3600),
	CONSTRAINT "commands_expires_after_creation" CHECK ("commands"."expires_at" > "commands"."created_at")
);
--> statement-breakpoint
ALTER TABLE "audit_log" ADD CONSTRAINT "audit_log_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commands" ADD CONSTRAINT "commands_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commands" ADD CONSTRAINT "commands_tenant_device_fk" FOREIGN KEY ("tenant_id","device_id") REFERENCES "public"."devices"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "commands" ADD CONSTRAINT "commands_tenant_requested_by_fk" FOREIGN KEY ("tenant_id","requested_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "audit_log_tenant_id_at_idx" ON "audit_log" USING btree ("tenant_id","at");--> statement-breakpoint
CREATE INDEX "commands_tenant_device_created_at_idx" ON "commands" USING btree ("tenant_id","device_id","created_at");--> statement-breakpoint
CREATE UNIQUE INDEX "commands_tenant_idempotency_key_unique" ON "commands" USING btree ("tenant_id","idempotency_key") WHERE "commands"."idempotency_key" IS NOT NULL;--> statement-breakpoint
-- Tenant isolation, as in 0005_enforce_tenant_isolation. No DELETE: commands are history.
GRANT SELECT, INSERT, UPDATE ON TABLE commands TO beacon_app, beacon_system;
--> statement-breakpoint
-- Append-only, first layer: the app's roles can add and read entries, never change or remove one.
GRANT SELECT, INSERT ON TABLE audit_log TO beacon_app, beacon_system;
--> statement-breakpoint
ALTER TABLE commands ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE commands FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE audit_log ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE audit_log FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON commands TO beacon_app USING (tenant_id = current_tenant_id());
--> statement-breakpoint
CREATE POLICY tenant_isolation ON audit_log TO beacon_app USING (tenant_id = current_tenant_id());
--> statement-breakpoint
CREATE POLICY system_access ON commands TO beacon_system USING (true);
--> statement-breakpoint
CREATE POLICY system_access ON audit_log TO beacon_system USING (true);
--> statement-breakpoint
-- Append-only, second layer: refuses changes from every role, the table owner and migrations
-- included, so a mistaken UPDATE in a future migration or a psql session fails too. A superuser
-- can still disable the trigger: tamper-proof needs a copy outside this database.
CREATE FUNCTION refuse_audit_log_change() RETURNS trigger
  LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'audit_log is append-only: % is not allowed', TG_OP
    USING ERRCODE = 'insufficient_privilege';
END
$$;
--> statement-breakpoint
CREATE TRIGGER audit_log_no_update_or_delete BEFORE UPDATE OR DELETE ON audit_log
  FOR EACH ROW EXECUTE FUNCTION refuse_audit_log_change();
--> statement-breakpoint
CREATE TRIGGER audit_log_no_truncate BEFORE TRUNCATE ON audit_log
  FOR EACH STATEMENT EXECUTE FUNCTION refuse_audit_log_change();
