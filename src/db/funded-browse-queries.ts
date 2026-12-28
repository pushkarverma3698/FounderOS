/**
 * FounderOS - browse and look up funded startups (T-142)
 * ======================================================
 * Reads for the Mini App Startups page, /startup and the hub tool. `BrowseStore` is the seam the callers use, so tests
 * give it an in-memory twin. A company he looks up himself is stored with verdict "skip", so the LinkedIn export
 * (which drops skip rows) never picks it up by itself.
 */

import { and, desc, eq, ilike, inArray, isNotNull, isNull, ne, or, type SQL } from "drizzle-orm";
import { normaliseCompanyName } from "../tools/jobhunt/sponsor-match.js";
import { getDb } from "./client.js";
import { fundedStartups, type FundedStartupRow } from "./funded-startups-schema.js";

export const BROWSE_FILTERS = ["all", "new", "researched", "sent", "replied", "skipped"] as const;
export type BrowseFilter = (typeof BROWSE_FILTERS)[number];
export const LOOKUP_SOURCE = "lookup";
const MAX_MATCHES = 5;

export interface BrowseStore {
  /** Newest first. `q` matches the company name or what it does; `filter` is what he did with the row. */
  browse(q: string, filter: BrowseFilter, limit: number): Promise<FundedStartupRow[]>;
  /** Rounds whose company is this name (exact key first, then names containing it), newest first. */
  findByName(name: string): Promise<FundedStartupRow[]>;
  /** Stores a company he asked about, once, with verdict skip. */
  insertLookup(name: string, now: Date): Promise<FundedStartupRow>;
}

/** A user string as a LIKE pattern: `%`, `_` and `\` lose their meaning. */
export const likeOf = (s: string): string => `%${s.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

export function filterWhere(filter: BrowseFilter): SQL | undefined {
  const t = fundedStartups;
  switch (filter) {
    case "new": return and(isNull(t.outreach_status), ne(t.verdict, "skip"));
    case "researched": return isNotNull(t.research);
    case "sent": case "replied": case "skipped": return eq(t.outreach_status, filter);
    default: return undefined;
  }
}

export function realBrowseStore(): BrowseStore {
  const t = fundedStartups;
  return {
    async browse(q, filter, limit) {
      const text = q.trim();
      const match = text ? or(ilike(t.company, likeOf(text)), ilike(t.what_it_does, likeOf(text))) : undefined;
      return getDb().select().from(t).where(and(match, filterWhere(filter))).orderBy(desc(t.announced_at)).limit(limit);
    },
    async findByName(name) {
      const text = name.trim();
      const key = normaliseCompanyName(text);
      if (!text || !key) return [];
      const rows = await getDb().select().from(t).where(or(eq(t.company_key, key), ilike(t.company, likeOf(text)))).orderBy(desc(t.announced_at)).limit(MAX_MATCHES * 2);
      return [...rows.filter((r) => r.company_key === key), ...rows.filter((r) => r.company_key !== key)].slice(0, MAX_MATCHES);
    },
    async insertLookup(name, now) {
      const company = name.trim().slice(0, 120);
      const key = normaliseCompanyName(company);
      const url = `${LOOKUP_SOURCE}:${key}`;
      await getDb().insert(t).values({
        company, company_key: key, announced_at: now, article_url: url, article_title: company, source: LOOKUP_SOURCE,
        verdict: "skip", reason: "Looked up by the founder; never exported.",
      }).onConflictDoNothing({ target: t.article_url });
      const [row] = await getDb().select().from(t).where(inArray(t.article_url, [url])).limit(1);
      if (!row) throw new Error("lookup row was not stored");
      return row;
    },
  };
}
