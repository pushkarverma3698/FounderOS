-- handoff_callback_deliveries: delivery ids of founderos-app callbacks already acted on (T-37).
--
-- 2026-12-02. The app delivers each answer at least once with a stable x-founderos-delivery id; the receiver
-- must act once. The primary key is the claim: INSERT ... ON CONFLICT DO NOTHING says who acts.
--
-- Additive and idempotent: nothing reads it until the flag HANDOFF_QUEUE_ENABLED is on.
-- Rollback (manual, no down migration):
--   DROP TABLE agents.handoff_callback_deliveries;
--
-- The journal `when` stays above every earlier entry (tests/unit/db/migration-journal.test.ts).

CREATE TABLE IF NOT EXISTS "agents"."handoff_callback_deliveries" (
	"delivery_id" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
