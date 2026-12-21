CREATE TABLE "metrics" (
	"tenant_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"received_at" timestamp with time zone NOT NULL,
	"cpu_percent" real NOT NULL,
	"memory_used_bytes" bigint NOT NULL,
	"memory_total_bytes" bigint NOT NULL,
	"disk_used_bytes" bigint NOT NULL,
	"disk_total_bytes" bigint NOT NULL,
	CONSTRAINT "metrics_pkey" PRIMARY KEY("device_id","received_at"),
	CONSTRAINT "metrics_cpu_range" CHECK ("metrics"."cpu_percent" BETWEEN 0 AND 100),
	CONSTRAINT "metrics_memory_range" CHECK ("metrics"."memory_used_bytes" BETWEEN 0 AND "metrics"."memory_total_bytes"),
	CONSTRAINT "metrics_disk_range" CHECK ("metrics"."disk_used_bytes" BETWEEN 0 AND "metrics"."disk_total_bytes")
);
--> statement-breakpoint
ALTER TABLE "metrics" ADD CONSTRAINT "metrics_tenant_device_fk" FOREIGN KEY ("tenant_id","device_id") REFERENCES "public"."devices"("tenant_id","id") ON DELETE no action ON UPDATE no action;