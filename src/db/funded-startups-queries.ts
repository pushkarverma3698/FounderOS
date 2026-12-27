/**
 * FounderOS - funded-startups reads and writes (T-132)
 * ====================================================
 * Moves rows for funded_startups and funded_articles_seen (see funded-startups-schema.ts). The rules (dedupe,
 * scoring, ranking) are pure and live in src/tools/jobhunt/funded-*.ts. `FundedStore` is the narrow seam the
 * runner uses, so tests give it an in-memory twin and never touch a database.
 */

import { and, desc, gte, inArray, isNull, ne } from "drizzle-orm";
import { getDb } from "./client.js";
import { fundedArticlesSeen, fundedStartups, type FundedStartupRow, type NewFundedStartup } from "./funded-startups-schema.js";

export interface SeenEntry {
  readonly key: string;
  readonly title: string;
  readonly outcome: "extracted" | "excluded" | "rejected";
}

export interface FundedStore {
  /** Which of these article keys a run already handled. */
  seenKeys(keys: readonly string[]): Promise<Set<string>>;
  /** Stored rounds of these companies announced since `since`. */
  recentRounds(companyKeys: readonly string[], since: Date): Promise<FundedStartupRow[]>;
  /** Insert one round. False when its article URL is already stored (a retry after a crash). */
  insertRound(row: NewFundedStartup): Promise<boolean>;
  markSeen(entries: readonly SeenEntry[]): Promise<void>;
  /** Unsent rows (not skipped) announced since `since`, newest first. */
  unsentRows(since: Date): Promise<FundedStartupRow[]>;
  /** Stamp rows as sent. Called only after Telegram confirmed the message. */
  markSent(ids: readonly string[], at: Date): Promise<void>;
  /** Every stored row announced since `since`, for the insight line. */
  rowsSince(since: Date): Promise<FundedStartupRow[]>;
}

export function realFundedStore(): FundedStore {
  return {
    async seenKeys(keys) {
      if (keys.length === 0) return new Set();
      const rows = await getDb().select({ key: fundedArticlesSeen.article_key }).from(fundedArticlesSeen).where(inArray(fundedArticlesSeen.article_key, [...keys]));
      return new Set(rows.map((r) => r.key));
    },
    async recentRounds(companyKeys, since) {
      if (companyKeys.length === 0) return [];
      return getDb()
        .select()
        .from(fundedStartups)
        .where(and(inArray(fundedStartups.company_key, [...companyKeys]), gte(fundedStartups.announced_at, since)));
    },
    async insertRound(row) {
      const inserted = await getDb().insert(fundedStartups).values(row).onConflictDoNothing({ target: fundedStartups.article_url }).returning({ id: fundedStartups.id });
      return inserted.length > 0;
    },
    async markSeen(entries) {
      if (entries.length === 0) return;
      await getDb()
        .insert(fundedArticlesSeen)
        .values(entries.map((e) => ({ article_key: e.key, title: e.title, outcome: e.outcome })))
        .onConflictDoNothing({ target: fundedArticlesSeen.article_key });
    },
    async unsentRows(since) {
      return getDb()
        .select()
        .from(fundedStartups)
        .where(and(isNull(fundedStartups.sent_at), ne(fundedStartups.verdict, "skip"), gte(fundedStartups.announced_at, since)))
        .orderBy(desc(fundedStartups.announced_at));
    },
    async markSent(ids, at) {
      if (ids.length === 0) return;
      await getDb().update(fundedStartups).set({ sent_at: at }).where(inArray(fundedStartups.id, [...ids]));
    },
    async rowsSince(since) {
      return getDb().select().from(fundedStartups).where(gte(fundedStartups.announced_at, since));
    },
  };
}
