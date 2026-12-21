CREATE TABLE "enrollment_tokens" (
	"id" uuid PRIMARY KEY DEFAULT uuidv7() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"token_hash" text NOT NULL,
	"expires_at" timestamp with time zone NOT NULL,
	"used_at" timestamp with time zone,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	CONSTRAINT "enrollment_tokens_token_hash_unique" UNIQUE("token_hash"),
	CONSTRAINT "enrollment_tokens_token_hash_format" CHECK ("enrollment_tokens"."token_hash" ~ '^[0-9a-f]{64}$')
);
--> statement-breakpoint
ALTER TABLE "devices" ADD COLUMN "credential_hash" text NOT NULL;--> statement-breakpoint
ALTER TABLE "enrollment_tokens" ADD CONSTRAINT "enrollment_tokens_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_credential_hash_unique" UNIQUE("credential_hash");--> statement-breakpoint
ALTER TABLE "devices" ADD CONSTRAINT "devices_credential_hash_format" CHECK ("devices"."credential_hash" ~ '^[0-9a-f]{64}$');