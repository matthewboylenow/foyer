ALTER TYPE "slide_template" ADD VALUE IF NOT EXISTS 'video_loop';
--> statement-breakpoint
ALTER TABLE "media" ADD COLUMN IF NOT EXISTS "duration_sec" real;
