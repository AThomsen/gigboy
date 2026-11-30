ALTER TABLE "song_stems" ADD COLUMN "kind" text DEFAULT 'upload' NOT NULL;--> statement-breakpoint
ALTER TABLE "song_stems" ADD COLUMN "visibility" text DEFAULT 'band' NOT NULL;--> statement-breakpoint
ALTER TABLE "song_stems" ADD COLUMN "label" text;--> statement-breakpoint
ALTER TABLE "song_stems" ADD COLUMN "start_ms" double precision DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "song_stems" ADD COLUMN "nudge_ms" double precision DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "song_stems" ADD COLUMN "record_transpose" integer DEFAULT 0 NOT NULL;--> statement-breakpoint
ALTER TABLE "song_stems" ADD COLUMN "record_speed" integer DEFAULT 100 NOT NULL;--> statement-breakpoint
ALTER TABLE "song_stems" ADD COLUMN "gain_db" real DEFAULT 0 NOT NULL;