-- funded_startups + funded_articles_seen (T-132, 2026-12-27): the daily funded-startups digest.
--
-- funded_startups holds one row per company round (the same round from three sites is one row), with the
-- article URL, the scoring verdict and sent_at (NULL until Telegram confirmed the digest naming it).
-- funded_articles_seen records which feed articles a run fully handled, so a day's feeds are not re-sent to the
-- model; an article lands there only after its model batch succeeded.
-- Additive and idempotent: nothing reads either table until the new cron runs; empty means "nothing seen yet".
--
-- Rollback (manual, no down migration):
--   DROP TABLE agents.funded_startups; DROP TABLE agents.funded_articles_seen;
-- Safe at any time: the digest cron then fails its first read and logs it; no other code touches them.
--
-- The journal `when` for this entry MUST stay above every earlier entry (tests/unit/db/migration-journal.test.ts).

CREATE TABLE IF NOT EXISTS "agents"."funded_startups" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"company" text NOT NULL,
	"company_key" text NOT NULL,
	"round" text,
	"amount_millions" numeric(16, 3),
	"currency" text,
	"country" text,
	"what_it_does" text,
	"sector" text,
	"announced_at" timestamp with time zone NOT NULL,
	"article_url" text NOT NULL,
	"article_title" text NOT NULL,
	"source" text NOT NULL,
	"verdict" text NOT NULL,
	"reason" text NOT NULL,
	"first_seen_at" timestamp with time zone DEFAULT now() NOT NULL,
	"sent_at" timestamp with time zone,
	CONSTRAINT "funded_startups_article_url_unique" UNIQUE("article_url")
);

CREATE INDEX IF NOT EXISTS "funded_startups_company_idx" ON "agents"."funded_startups" USING btree ("company_key","announced_at");

CREATE TABLE IF NOT EXISTS "agents"."funded_articles_seen" (
	"article_key" text PRIMARY KEY NOT NULL,
	"title" text NOT NULL,
	"outcome" text NOT NULL,
	"seen_at" timestamp with time zone DEFAULT now() NOT NULL
);
