/**
 * FounderOS - research runs for funded startups (T-135)
 * =====================================================
 * `researchRow` is the one path for a Research tap and for the daily top rows: claim the row first (one conditional
 * UPDATE, so a double tap runs once), research with a time limit, store the brief with the row, release the claim on
 * failure. `runDailyResearch` runs after the digest was sent, handles each of at most 3 rows on its own, and never
 * throws: a research failure cannot break, delay or repeat the digest. Messages go only to
 * the jobs group or the founder's own chat (funded-chat.ts).
 */

import { childLogger } from "../infra/logger.js";
import { realResearchStore, type ResearchStore, type ResearchTrigger } from "../db/funded-research-queries.js";
import type { FundedStartupRow } from "../db/funded-startups-schema.js";
import type { ExtractModel } from "../tools/jobhunt/funded-extract.js";
import { researchCompany, type Brief } from "../tools/jobhunt/funded-research.js";
import { googleNewsId, resolveGoogleNews } from "../tools/jobhunt/funded-gnews.js";
import { fetchPage, type PageResult } from "../tools/jobhunt/funded-research-fetch.js";
import { outreachKeyboard, hasFacts, renderBrief, renderWeekly, weeklyCounts, type Button } from "../tools/jobhunt/funded-research-format.js";

const log = childLogger({ module: "funded-research" });

/** Most rows researched automatically after one digest. */
export const DAILY_RESEARCH_MAX = 3;
const RESEARCH_TIMEOUT_MS = 120_000;

export interface ResearchRunDeps {
  readonly now: () => Date;
  readonly store: ResearchStore;
  readonly model: ExtractModel;
  readonly fetchPage: Parameters<typeof researchCompany>[1]["fetchPage"];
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
    if (row.research) return { status: "cached", brief: row.research as Brief };
    claimed = await deps.store.claim(id, deps.now(), by);
    if (!claimed) return { status: "busy" };
    const brief = await withTimeout(researchCompany({ company: row.company, whatItDoes: row.what_it_does, verdict: row.verdict, articleUrl: row.article_url }, deps, deps.now()), RESEARCH_TIMEOUT_MS);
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
 * Today's top rows first (at most 3), then, only in the slots they leave, rows from the last 7 days whose research came
 * back incomplete (3 attempts in all, 20 hours apart), so the same failing companies never take every slot every day.
 * Each row on its own; never throws. A retry that is still empty sends nothing again.
 */
export async function runDailyResearch(ids: readonly string[], deps: ResearchRunDeps, send: (html: string, keyboard: Button[][]) => Promise<void>): Promise<void> {
  const fresh = ids.slice(0, DAILY_RESEARCH_MAX);
  const retries = DAILY_RESEARCH_MAX > fresh.length
    ? (await deps.store.retryCandidates(deps.now(), DAILY_RESEARCH_MAX - fresh.length).catch((err: unknown) => { log.error({ err: String(err) }, "Research retry list failed"); return [] as string[]; })).filter((id) => !fresh.includes(id)) // allow-failopen: no retries today, the fresh rows still run
    : [];
  for (const [id, isRetry] of [...fresh.map((f) => [f, false] as const), ...retries.map((r) => [r, true] as const)]) {
    try {
      const out = await researchRow(id, deps, "daily");
      if (out.status === "done" && (!isRetry || hasFacts(out.brief))) await send(renderBrief(out.brief), outreachKeyboard(id));
    } catch (err) {
      log.error({ err: String(err).slice(0, 200), id }, "Daily funded research could not be sent"); // allow-failopen: the next row still runs
    }
  }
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
  return { now: () => new Date(), store: realResearchStore(), model, fetchPage: (url) => readResearchPage(url) };
}
