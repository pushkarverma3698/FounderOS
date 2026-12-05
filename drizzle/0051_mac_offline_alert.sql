-- agents.mac_worker_beat.offline_alerted_for (T-60, 2026-12-05): the last_beat_at value the Mac-offline alert was sent
-- for; NULL = no open alert. Persisted so a process restart does not repeat the alert. Additive, nullable.
-- Rollback (manual): ALTER TABLE "agents"."mac_worker_beat" DROP COLUMN "offline_alerted_for";
ALTER TABLE "agents"."mac_worker_beat" ADD COLUMN IF NOT EXISTS "offline_alerted_for" timestamp with time zone;
