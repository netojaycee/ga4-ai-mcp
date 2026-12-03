CREATE TABLE "meta_connections" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"user_id" uuid NOT NULL,
	"meta_user_id" text NOT NULL,
	"meta_name" text,
	"token_enc" text NOT NULL,
	"enc_key_version" integer NOT NULL,
	"scopes" text[] DEFAULT '{}'::text[] NOT NULL,
	"status" text DEFAULT 'active' NOT NULL,
	"expires_at" timestamp with time zone,
	"connected_at" timestamp with time zone DEFAULT now() NOT NULL,
	"last_extended_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "meta_connections" ADD CONSTRAINT "meta_connections_user_id_users_id_fk" FOREIGN KEY ("user_id") REFERENCES "public"."users"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "meta_connections_user_meta_uq" ON "meta_connections" USING btree ("user_id","meta_user_id");--> statement-breakpoint
CREATE INDEX "meta_connections_user_idx" ON "meta_connections" USING btree ("user_id");