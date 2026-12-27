/**
 * FounderOS - funded_startups and funded_articles_seen (Drizzle schema)
 * =====================================================================
 * Migration: drizzle/0052_funded_startups.sql (T-132). Re-exported from src/db/schema.ts (one line) so
 * tests/unit/db/schema-migration-parity.test.ts sees both tables. Own file for the same reason as
 * job-digest-schema.ts: schema.ts is far over the 400-line budget.
 *
 * funded_startups: one row per company ROUND, not per article. The same round reported by three sites is one
 * row (the first article's URL is kept); a later round of the same company is a new row. `sent_at` is stamped
 * only after Telegram confirms the digest, so a failed send leaves the row unsent and the next run retries it.
 *
 * funded_articles_seen: which feed articles a run has fully handled, keyed by the normalised headline. An
 * article is written here only after its model batch succeeded, so a failed batch is retried on the next run.
 */

import { index, integer, jsonb, numeric, pgSchema, text, timestamp, uuid } from "drizzle-orm/pg-core";

const agents = pgSchema("agents");

/** What the scoring function decided about one round. */
export type FundedVerdict = "job_target" | "client_lead" | "skip";

export const fundedStartups = agents.table(
  "funded_startups",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    /** The company as the article names it. */
    company: text("company").notNull(),
    /** normaliseCompanyName(company): the identity used to find the same round again. */
    company_key: text("company_key").notNull(),
    /** pre-seed | seed | series-a ... | grant | debt | other; NULL when the source does not say. */
    round: text("round"),
    /** Amount in millions of `currency`; NULL when the source states none. */
    amount_millions: numeric("amount_millions", { precision: 16, scale: 3 }),
    currency: text("currency"),
    /** ISO 3166-1 alpha-2, upper case; NULL when the source does not say. */
    country: text("country"),
    what_it_does: text("what_it_does"),
    /** ai | software | dev_tool | other; NULL when unclear. */
    sector: text("sector"),
    announced_at: timestamp("announced_at", { withTimezone: true }).notNull(),
    /** The first article that reported the round. Unique: one article, one row. */
    article_url: text("article_url").notNull().unique(),
    article_title: text("article_title").notNull(),
    source: text("source").notNull(),
    verdict: text("verdict").$type<FundedVerdict>().notNull(),
    /** Why the scoring function chose the verdict, as a sentence. */
    reason: text("reason").notNull(),
    first_seen_at: timestamp("first_seen_at", { withTimezone: true }).notNull().defaultNow(),
    /** NULL until Telegram confirmed the digest that named this row. */
    sent_at: timestamp("sent_at", { withTimezone: true }),
    /** T-135 (drizzle/0053): the researched brief and draft; NULL until researched. */
    research: jsonb("research"),
    /** The claim that stops a double tap researching twice; older than RESEARCH_CLAIM_TTL_MS counts as abandoned. */
    research_started_at: timestamp("research_started_at", { withTimezone: true }),
    researched_at: timestamp("researched_at", { withTimezone: true }),
    /** How many research runs started (a claim counts); bounds the daily retry of rows that came back incomplete. */
    research_attempts: integer("research_attempts").notNull().default(0),
    research_last_attempt_at: timestamp("research_last_attempt_at", { withTimezone: true }),
    /** sent | skipped | replied, by one tap; NULL until he taps. */
    outreach_status: text("outreach_status"),
    outreach_at: timestamp("outreach_at", { withTimezone: true }),
  },
  (t) => [index("funded_startups_company_idx").on(t.company_key, t.announced_at)],
);

export const fundedArticlesSeen = agents.table("funded_articles_seen", {
  /** Normalised headline hash, so one story on three sites is one key. */
  article_key: text("article_key").primaryKey(),
  title: text("title").notNull(),
  /** extracted | excluded | rejected: what the run made of it. */
  outcome: text("outcome").notNull(),
  seen_at: timestamp("seen_at", { withTimezone: true }).notNull().defaultNow(),
});

export type FundedStartupRow = typeof fundedStartups.$inferSelect;
export type NewFundedStartup = typeof fundedStartups.$inferInsert;
