-- Moved first by hand: the foreign keys below need this unique constraint to exist.
ALTER TABLE "users" ADD CONSTRAINT "users_tenant_id_id_unique" UNIQUE("tenant_id","id");--> statement-breakpoint
ALTER TABLE "alerts" ADD COLUMN "acknowledged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "alerts" ADD COLUMN "acknowledged_by" uuid;--> statement-breakpoint
ALTER TABLE "alerts" ADD COLUMN "resolved_by" uuid;--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_tenant_acknowledged_by_fk" FOREIGN KEY ("tenant_id","acknowledged_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_tenant_resolved_by_fk" FOREIGN KEY ("tenant_id","resolved_by") REFERENCES "public"."users"("tenant_id","id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "alerts_tenant_id_opened_at_idx" ON "alerts" USING btree ("tenant_id","opened_at");--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_acknowledged_at_matches_status" CHECK (CASE "alerts"."status"
        WHEN 'open' THEN "alerts"."acknowledged_at" IS NULL
        WHEN 'acknowledged' THEN "alerts"."acknowledged_at" IS NOT NULL
        ELSE true
      END);--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_acknowledged_by_with_time" CHECK (("alerts"."acknowledged_at" IS NULL) = ("alerts"."acknowledged_by" IS NULL));--> statement-breakpoint
ALTER TABLE "alerts" ADD CONSTRAINT "alerts_resolved_by_only_when_resolved" CHECK ("alerts"."resolved_by" IS NULL OR "alerts"."status" = 'resolved');