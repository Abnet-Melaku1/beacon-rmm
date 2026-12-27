CREATE TABLE "alert_rules" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"kind" text NOT NULL,
	"threshold" integer NOT NULL,
	"enabled" boolean DEFAULT true NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "alert_rules_tenant_id_kind_unique" UNIQUE("tenant_id","kind"),
	CONSTRAINT "alert_rules_tenant_id_id_unique" UNIQUE("tenant_id","id"),
	CONSTRAINT "alert_rules_kind_known" CHECK ("alert_rules"."kind" IN ('device_offline', 'disk_usage')),
	CONSTRAINT "alert_rules_threshold_range" CHECK (("alert_rules"."kind" = 'device_offline' AND "alert_rules"."threshold" BETWEEN 30 AND 86400)
        OR ("alert_rules"."kind" = 'disk_usage' AND "alert_rules"."threshold" BETWEEN 1 AND 99))
);
--> statement-breakpoint
CREATE TABLE "alerts" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"rule_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"status" text DEFAULT 'open' NOT NULL,
	"observed_value" real NOT NULL,
	"opened_at" timestamp with time zone NOT NULL,
	"resolved_at" timestamp with time zone,
	CONSTRAINT "alerts_status_known" CHECK ("alerts"."status" IN ('open', 'acknowledged', 'resolved')),
	CONSTRAINT "alerts_resolved_at_matches_status" CHECK (("alerts"."status" = 'resolved') = ("alerts"."resolved_at" IS NOT NULL))
);
--> statement-breakpoint
ALTER TABLE "alert_rules" ADD CONSTRAINT "alert_rules_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_tenant_rule_fk" FOREIGN KEY ("tenant_id","rule_id") REFERENCES "public"."alert_rules"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_tenant_device_fk" FOREIGN KEY ("tenant_id","device_id") REFERENCES "public"."devices"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "alerts_one_active_per_rule_device" ON "alerts" USING btree ("rule_id","device_id") WHERE "alerts"."status" <> 'resolved';--> statement-breakpoint
-- Tenant isolation, as in 0005_enforce_tenant_isolation: added in the same migration, so these
-- tables never exist without their policies.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE alert_rules, alerts TO beacon_app, beacon_system;
--> statement-breakpoint
ALTER TABLE alert_rules ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE alert_rules FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE alerts ENABLE ROW LEVEL SECURITY;
--> statement-breakpoint
ALTER TABLE alerts FORCE ROW LEVEL SECURITY;
--> statement-breakpoint
CREATE POLICY tenant_isolation ON alert_rules TO beacon_app USING (tenant_id = current_tenant_id());
--> statement-breakpoint
CREATE POLICY tenant_isolation ON alerts TO beacon_app USING (tenant_id = current_tenant_id());
--> statement-breakpoint
CREATE POLICY system_access ON alert_rules TO beacon_system USING (true);
--> statement-breakpoint
CREATE POLICY system_access ON alerts TO beacon_system USING (true);
