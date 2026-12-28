-- funded_startups research + outreach columns (T-135, 2026-12-27): the researched brief and draft are stored with the row.
--
-- research: the brief and draft as JSON (NULL until researched). research_started_at: the claim that stops a double tap
-- or a retry from researching the same row twice (a claim older than 15 minutes counts as abandoned).
-- research_attempts / research_last_attempt_at: how often and when research started; a brief that came back incomplete
-- (site refused, model down) is not stored and is retried by the daily run, at most 3 attempts, 20 hours apart.
-- outreach_status: sent | skipped | replied, set by one tap; NULL until he taps.
-- Additive and idempotent: nothing reads these columns until the new code runs; NULL means "not researched yet".
--
-- Rollback (manual, no down migration):
--   ALTER TABLE agents.funded_startups DROP COLUMN research, DROP COLUMN research_started_at, DROP COLUMN researched_at, DROP COLUMN research_attempts, DROP COLUMN research_last_attempt_at,
--     DROP COLUMN outreach_status, DROP COLUMN outreach_at;
-- Safe at any time: the code that writes them then fails per row and is caught; the digest does not read them.
--
-- The journal `when` for this entry MUST stay above every earlier entry (tests/unit/db/migration-journal.test.ts).

ALTER TABLE "agents"."funded_startups" ADD COLUMN IF NOT EXISTS "research" jsonb;
ALTER TABLE "agents"."funded_startups" ADD COLUMN IF NOT EXISTS "research_started_at" timestamp with time zone;
ALTER TABLE "agents"."funded_startups" ADD COLUMN IF NOT EXISTS "researched_at" timestamp with time zone;
ALTER TABLE "agents"."funded_startups" ADD COLUMN IF NOT EXISTS "outreach_status" text;
ALTER TABLE "agents"."funded_startups" ADD COLUMN IF NOT EXISTS "outreach_at" timestamp with time zone;
ALTER TABLE "agents"."funded_startups" ADD COLUMN IF NOT EXISTS "research_attempts" integer DEFAULT 0 NOT NULL;
ALTER TABLE "agents"."funded_startups" ADD COLUMN IF NOT EXISTS "research_last_attempt_at" timestamp with time zone;
