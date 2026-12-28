/**
 * FounderOS - research runs for funded startups (T-135)
 * =====================================================
 * `researchRow` is the one path for a Research tap and for the daily top rows: claim the row first (one conditional
 * UPDATE, so a double tap runs once), research with a time limit, store the brief with the row, release the claim on
 * failure. A country found on the way is stored and the row is scored again with it (T-140). `runDailyResearch` runs
 * after the digest was sent, handles each of at most 11 rows on its own, sends at most 3 of them and keeps the rest for
 * a tap, and never throws: a research failure cannot break, delay or repeat the digest. Messages go only to
 * the jobs group or the founder's own chat (funded-chat.ts).
 */

import { childLogger } from "../infra/logger.js";
import { realResearchStore, type ResearchStore, type ResearchTrigger } from "../db/funded-research-queries.js";
import type { FundedStartupRow } from "../db/funded-startups-schema.js";
import type { ExtractModel } from "../tools/jobhunt/funded-extract.js";
import { BRIEF_VERSION, researchCompany, type Brief, type ResearchDeps } from "../tools/jobhunt/funded-research.js";
import { googleNewsId, resolveGoogleNews } from "../tools/jobhunt/funded-gnews.js";
import { fetchPage, type PageResult } from "../tools/jobhunt/funded-research-fetch.js";
import { readBoard } from "../tools/jobhunt/funded-roles.js";
import { scoreStartup, type Score } from "../tools/jobhunt/funded-score.js";
import { realSources } from "../tools/jobhunt/funded-sources.js";
import { matchSponsor } from "../tools/jobhunt/sponsor-match.js";
import { getSponsorIndex } from "../tools/jobhunt/sponsor-registry.js";
import { outreachKeyboard, hasFacts, renderBrief, renderWeekly, weeklyCounts, type Button } from "../tools/jobhunt/funded-research-format.js";

const log = childLogger({ module: "funded-research" });

/** Most of today's digest rows researched automatically. */
export const DAILY_RESEARCH_MAX = 8;
/** Slots a day for older rows without a current brief, on top of those: a full digest must not starve them. */
export const DAILY_RETRY_SLOTS = 3;
/** Most of them sent as a message. The others are stored, so a Research tap answers at once. */
export const DAILY_SEND_MAX = 3;
const RESEARCH_TIMEOUT_MS = 180_000;

export interface ResearchRunDeps {
  readonly now: () => Date;
  readonly store: ResearchStore;
  readonly model: ExtractModel;
  readonly fetchPage: ResearchDeps["fetchPage"];
  /** News, Y Combinator and GitHub. Absent in tests that do not cover them. */
  readonly sources?: ResearchDeps["sources"];
  readonly readBoard?: ResearchDeps["readBoard"];
  readonly isSponsor?: (company: string) => boolean;
}

/** On the IND sponsor register. */
export function isListedSponsor(company: string): boolean {
  try {
    return matchSponsor(company, getSponsorIndex()).verdict === "sponsor";
  } catch (err) {
    log.warn({ err: (err as Error).message }, "Sponsor register unavailable; treating the company as not on it");
    return false; // allow-failopen: without the register a company is simply not a sponsor target; the NL country check still applies
  }
}

/** The score of a row once its country is known. A lead he was already shown never drops to "skip". */
function scoreWith(row: FundedStartupRow, country: string, isSponsor: (company: string) => boolean): Score {
  const score = scoreStartup({ country, sector: row.sector, round: row.round, isSponsor: isSponsor(row.company) });
  return score.verdict === "skip" && row.verdict !== "skip" ? { verdict: row.verdict, reason: row.reason } : score;
}

export type ResearchOutcome =
  | { readonly status: "done" | "cached"; readonly brief: Brief }
  | { readonly status: "busy" | "missing" | "failed" };

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("research timed out")), ms); });
  return Promise.race([work, limit]).finally(() => clearTimeout(timer));
}

export async function researchRow(id: string, deps: ResearchRunDeps, by: ResearchTrigger): Promise<ResearchOutcome> {
  let claimed = false;
  try {
    const row: FundedStartupRow | null = await deps.store.getRow(id);
    if (!row) return { status: "missing" };
    const stored = row.research as Brief | null;
    if (stored?.v === BRIEF_VERSION) return { status: "cached", brief: stored };
    claimed = await deps.store.claim(id, deps.now(), by);
    if (!claimed) return { status: "busy" };
    const score = (country: string): Score => scoreWith(row, country, deps.isSponsor ?? (() => false));
    const input = { company: row.company, whatItDoes: row.what_it_does, verdict: row.verdict, articleUrl: row.article_url, country: row.country };
    const brief = await withTimeout(researchCompany(input, { ...deps, rescore: (country) => score(country).verdict }, deps.now()), RESEARCH_TIMEOUT_MS);
    if (brief.country && !row.country) await deps.store.setCountry(id, { country: brief.country, ...score(brief.country) });
    // Only a complete brief is final. One with a refused page or a failed model is sent but not stored, and the claim is released so a tap or the daily retry can try again.
    if (brief.complete === false) {
      await deps.store.release(id);
      claimed = false;
    } else {
      await deps.store.save(id, brief, deps.now());
    }
    return { status: "done", brief };
  } catch (err) {
    log.error({ err: String(err).slice(0, 200), id }, "Funded startup research failed");
    if (claimed) await deps.store.release(id).catch((e: unknown) => log.error({ err: String(e) }, "Research claim could not be released")); // allow-failopen: the claim expires by itself after 15 minutes
    return { status: "failed" };
  }
}

/**
 * Today's top rows first (at most 8), then rows from the last 7 days without a current brief (3 attempts in all, 20 hours
 * apart): the slots the fresh rows leave, and never fewer than 3, so a full digest cannot starve them.
 * Each row on its own; never throws. A retry that is still empty sends nothing again.
 * Returns how many briefs were made.
 */
export async function runDailyResearch(ids: readonly string[], deps: ResearchRunDeps, send: (html: string, keyboard: Button[][]) => Promise<void>): Promise<number> {
  const fresh = ids.slice(0, DAILY_RESEARCH_MAX);
  const slots = Math.max(DAILY_RETRY_SLOTS, DAILY_RESEARCH_MAX - fresh.length);
  // Today's rows are on the retry list too (never tried, so first): ask for that many more, or they would use up the slots.
  const waiting = await deps.store.retryCandidates(deps.now(), slots + ids.length).catch((err: unknown) => { log.error({ err: String(err) }, "Research retry list failed"); return [] as string[]; }); // allow-failopen: no retries today, the fresh rows still run
  const retries = waiting.filter((id) => !fresh.includes(id)).slice(0, slots);
  let [made, sent] = [0, 0];
  for (const [id, isRetry] of [...fresh.map((f) => [f, false] as const), ...retries.map((r) => [r, true] as const)]) {
    try {
      const out = await researchRow(id, deps, "daily");
      if (out.status !== "done") continue;
      made += 1;
      if (sent >= DAILY_SEND_MAX || (isRetry && !hasFacts(out.brief))) continue;
      sent += 1;
      await send(renderBrief(out.brief), outreachKeyboard(id));
    } catch (err) {
      log.error({ err: String(err).slice(0, 200), id }, "Daily funded research could not be sent"); // allow-failopen: the next row still runs
    }
  }
  return made;
}

export interface WeeklySummaryDeps {
  readonly now: () => Date;
  /** Announced, researched or tapped since then (`ResearchStore.activeSince`). */
  readonly activeSince: (since: Date) => Promise<FundedStartupRow[]>;
  /** The jobs group (fundedSendTo in funded-chat.ts). */
  readonly send: (html: string) => Promise<void>;
}

/** Monday: found, researched, sent, replied for the last 7 days, to the jobs group. Never throws. */
export async function runFundedWeeklySummary(deps: WeeklySummaryDeps): Promise<void> {
  try {
    const now = deps.now();
    await deps.send(renderWeekly(weeklyCounts(await deps.activeSince(new Date(now.getTime() - 7 * 24 * 3_600_000)), now)));
  } catch (err) {
    log.error({ err: String(err).slice(0, 200) }, "Funded startups weekly summary failed"); // allow-failopen: a missed Monday line is not worth a crash; the next Monday sends it
  }
}

/** A page for research. A Google News link is opened at the publisher; when Google does not say where that is, "refused", so it is retried. */
export async function readResearchPage(url: string, resolve = resolveGoogleNews, read: (url: string) => Promise<PageResult> = fetchPage): Promise<PageResult> {
  const id = googleNewsId(url);
  const target = id ? await resolve(id) : url;
  return target ? read(target) : "refused";
}

export function realResearchDeps(model: ExtractModel): ResearchRunDeps {
  return { now: () => new Date(), store: realResearchStore(), model, fetchPage: (url) => readResearchPage(url), sources: realSources(), readBoard, isSponsor: isListedSponsor };
}
