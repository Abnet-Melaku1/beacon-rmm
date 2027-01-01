ALTER TABLE "commands" ADD COLUMN "signed_payload" text;--> statement-breakpoint
ALTER TABLE "commands" ADD COLUMN "signature" text;--> statement-breakpoint
ALTER TABLE "commands" ADD COLUMN "signing_key_id" text;--> statement-breakpoint
ALTER TABLE "commands" ADD COLUMN "sent_at" timestamp with time zone;--> statement-breakpoint
CREATE INDEX "commands_pending_device_idx" ON "commands" USING btree ("device_id") WHERE "commands"."status" = 'pending';--> statement-breakpoint
ALTER TABLE "commands" ADD CONSTRAINT "commands_signature_complete" CHECK (("commands"."signed_payload" IS NULL) = ("commands"."signature" IS NULL)
        AND ("commands"."signature" IS NULL) = ("commands"."signing_key_id" IS NULL));--> statement-breakpoint
ALTER TABLE "commands" ADD CONSTRAINT "commands_sent_only_when_signed" CHECK ("commands"."sent_at" IS NULL OR "commands"."signature" IS NOT NULL);