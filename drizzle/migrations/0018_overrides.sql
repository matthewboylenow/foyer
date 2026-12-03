ALTER TYPE "slide_template" ADD VALUE IF NOT EXISTS 'external_url';
--> statement-breakpoint
ALTER TABLE "settings" ADD COLUMN "timezone" text DEFAULT 'UTC' NOT NULL;
--> statement-breakpoint
-- The pilot parish (a single-tenant install) is in the Eastern US; any
-- later tenant starts at UTC and sets its zone in Settings.
UPDATE "settings" SET "timezone" = 'America/New_York' WHERE (SELECT count(*) FROM "tenants") = 1;
--> statement-breakpoint
ALTER TABLE "displays" ADD COLUMN "default_content" jsonb;
--> statement-breakpoint
CREATE TABLE "overrides" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"name" text NOT NULL,
	"kind" text NOT NULL,
	"content" jsonb NOT NULL,
	"target_displays" jsonb DEFAULT '[]'::jsonb NOT NULL,
	"priority" integer DEFAULT 50 NOT NULL,
	"start_at" timestamp with time zone,
	"end_at" timestamp with time zone,
	"recurrence" jsonb,
	"active" boolean DEFAULT true NOT NULL,
	"ended_at" timestamp with time zone,
	"created_by" text,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL,
	"updated_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "overrides" ADD CONSTRAINT "overrides_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "overrides_tenant_idx" ON "overrides" USING btree ("tenant_id");
