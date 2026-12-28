/**
 * FounderOS - funded-startups research and outreach storage (T-135)
 * =================================================================
 * Reads and writes the research/outreach columns of agents.funded_startups (drizzle/0053). `claim` is one
 * conditional UPDATE, so a double tap or a retry cannot research the same row twice: the second caller gets false.
 * A claim older than RESEARCH_CLAIM_TTL_MS counts as abandoned (a crash mid-research), and the row can be claimed again.
 */

import { and, eq, gte, isNull, lt, lte, ne, or, sql } from "drizzle-orm";
import { BRIEF_VERSION } from "../tools/jobhunt/funded-research.js";
import { getDb } from "./client.js";
import { fundedStartups, type FundedStartupRow } from "./funded-startups-schema.js";

export const RESEARCH_CLAIM_TTL_MS = 15 * 60_000;
/** A row whose research came back incomplete is retried by the daily run at most this many attempts in all, this far apart. */
export const MAX_RESEARCH_ATTEMPTS = 3;
export const RETRY_GAP_MS = 20 * 3_600_000;
const RETRY_WINDOW_MS = 7 * 24 * 3_600_000;
export const OUTREACH_STATUSES = ["sent", "skipped", "replied"] as const;
export type OutreachStatus = (typeof OUTREACH_STATUSES)[number];

export type ResearchTrigger = "daily" | "tap";

export interface ResearchStore {
  getRow(id: string): Promise<FundedStartupRow | null>;
  /** True for exactly one caller while the row has no brief and no live claim. Only a daily run uses up an attempt; a tap does not. */
  claim(id: string, now: Date, by: ResearchTrigger): Promise<boolean>;
  /** Stores a COMPLETE brief as final. An incomplete one is never saved: the claim is released instead. */
  save(id: string, brief: unknown, at: Date): Promise<void>;
  /** Sent rows from the last 7 days that he has not acted on, with no brief of the current version, under the attempt cap and not tried within RETRY_GAP_MS. Never-tried rows come first. */
  retryCandidates(now: Date, limit: number): Promise<string[]>;
  /** The country research found for a row that had none, with the verdict it leads to. Never overwrites a known country. */
  setCountry(id: string, change: { country: string; verdict: FundedStartupRow["verdict"]; reason: string }): Promise<void>;
  /** Lets the row be researched again after a failure. Never clears a stored brief. */
  release(id: string): Promise<void>;
  setOutreach(id: string, status: OutreachStatus, at: Date): Promise<boolean>;
  /** Rows announced, researched or tapped since `since`, whatever the age of the round. */
  activeSince(since: Date): Promise<FundedStartupRow[]>;
}

export function realResearchStore(): ResearchStore {
  const t = fundedStartups;
  /** No brief yet, or one of an older shape (T-140): both are open for research. */
  const open = or(isNull(t.research), sql`coalesce((${t.research}->>'v')::int, 1) < ${BRIEF_VERSION}`);
  return {
    async getRow(id) {
      return (await getDb().select().from(t).where(eq(t.id, id)).limit(1))[0] ?? null;
    },
    async claim(id, now, by) {
      const stale = new Date(now.getTime() - RESEARCH_CLAIM_TTL_MS);
      const rows = await getDb().update(t).set({ research_started_at: now, research_last_attempt_at: now, ...(by === "daily" ? { research_attempts: sql`${t.research_attempts} + 1` } : {}) })
        .where(and(eq(t.id, id), open, or(isNull(t.research_started_at), lt(t.research_started_at, stale)))).returning({ id: t.id });
      return rows.length > 0;
    },
    async save(id, brief, at) {
      await getDb().update(t).set({ research: brief, researched_at: at }).where(eq(t.id, id));
    },
    async release(id) {
      await getDb().update(t).set({ research_started_at: null }).where(and(eq(t.id, id), open));
    },
    async retryCandidates(now, limit) {
      const rows = await getDb().select({ id: t.id }).from(t).where(and(
        open, isNull(t.outreach_status), ne(t.verdict, "skip"), gte(t.sent_at, new Date(now.getTime() - RETRY_WINDOW_MS)),
        lt(t.research_attempts, MAX_RESEARCH_ATTEMPTS), or(isNull(t.research_last_attempt_at), lte(t.research_last_attempt_at, new Date(now.getTime() - RETRY_GAP_MS))),
      )).orderBy(sql`${t.research_last_attempt_at} asc nulls first`).limit(limit);
      return rows.map((r) => r.id);
    },
    async setCountry(id, change) {
      await getDb().update(t).set(change).where(and(eq(t.id, id), isNull(t.country)));
    },
    async activeSince(since) {
      return getDb().select().from(t).where(or(gte(t.announced_at, since), gte(t.researched_at, since), gte(t.outreach_at, since)));
    },
    async setOutreach(id, status, at) {
      return (await getDb().update(t).set({ outreach_status: status, outreach_at: at }).where(eq(t.id, id)).returning({ id: t.id })).length > 0;
    },
  };
}
