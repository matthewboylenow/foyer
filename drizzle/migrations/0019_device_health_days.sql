CREATE TABLE "device_health_days" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"tenant_id" uuid NOT NULL,
	"device_id" uuid NOT NULL,
	"display_id" uuid NOT NULL,
	"day" date NOT NULL,
	"beats" integer DEFAULT 0 NOT NULL,
	"uptime_pct" real,
	"temp_mean_c" real,
	"temp_max_c" real,
	"throttled_min" integer DEFAULT 0 NOT NULL,
	"offline_min" integer DEFAULT 0 NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
ALTER TABLE "device_health_days" ADD CONSTRAINT "device_health_days_tenant_id_tenants_id_fk" FOREIGN KEY ("tenant_id") REFERENCES "public"."tenants"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "device_health_days" ADD CONSTRAINT "device_health_days_device_id_devices_id_fk" FOREIGN KEY ("device_id") REFERENCES "public"."devices"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "device_health_days_device_day_uq" ON "device_health_days" USING btree ("device_id","day");
--> statement-breakpoint
CREATE INDEX "device_health_days_tenant_day_idx" ON "device_health_days" USING btree ("tenant_id","day");
