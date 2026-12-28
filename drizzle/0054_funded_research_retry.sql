-- Let the empty research briefs of 2026-12-28 be researched again (T-135).
--
-- The first live run opened Google News pages instead of the articles, found nothing, and stored three briefs that hold
-- no fact at all as final, so a Research tap would return the empty brief for ever. This clears only a brief that has
-- no website, no quote, no role and no draft, on a Google News row. There is nothing in such a brief to lose.
-- Idempotent: it matches only briefs that hold no fact.
--
-- Rollback: none needed, the columns go back to "not researched yet".
--
-- The journal `when` for this entry MUST stay above every earlier entry (tests/unit/db/migration-journal.test.ts).

UPDATE "agents"."funded_startups"
SET "research" = NULL, "researched_at" = NULL, "research_started_at" = NULL
WHERE "article_url" LIKE 'https://news.google.com/%'
  AND "research" IS NOT NULL
  AND "research"->>'website' IS NULL AND "research"->>'builds' IS NULL AND "research"->>'need' IS NULL
  AND "research"->>'contact' IS NULL AND "research"->>'draft' IS NULL
  AND jsonb_array_length(COALESCE("research"->'roles', '[]'::jsonb)) = 0;
