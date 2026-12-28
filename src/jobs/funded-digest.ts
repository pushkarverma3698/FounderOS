/**
 * FounderOS - daily funded-startups digest (T-132)
 * ================================================
 * Read feeds, extract facts with the worker model, score, store each company round once, send ONE Telegram
 * message to the founder's own chat. Everything that touches the world is injected (`FundedDigestDeps`), so the
 * flow is tested keyless and offline.
 *
 * Sending is at-least-once on purpose: rows are stamped sent only AFTER Telegram confirms, so a crash between
 * the send and the stamp repeats one digest the next day instead of losing it. A failed send leaves the rows
 * unsent, and the next run retries them (they expire after UNSENT_MAX_AGE_DAYS so old news is not sent late).
 *
 * An article is marked seen only when its model batch worked, so a failed batch is retried on the next run.
 */

import { env } from "../core/config.js";
import { childLogger } from "../infra/logger.js";
import { sendMessageTo } from "../infra/telegram-send.js";
import { realFundedStore, type FundedStore, type SeenEntry } from "../db/funded-startups-queries.js";
import type { FundedStartupRow, NewFundedStartup } from "../db/funded-startups-schema.js";
import { extractAll, type ArticleOutcome, type ExtractModel } from "../tools/jobhunt/funded-extract.js";
import { readAllFeeds, selectCandidates, type FeedArticle, type FeedFailure } from "../tools/jobhunt/funded-feeds.js";
import { emptyDigestLine, failureLine, renderDigest, DIGEST_MAX_ROWS, type DigestRow } from "../tools/jobhunt/funded-digest-format.js";
import { INSIGHT_DAYS, DEDUPE_WINDOW_DAYS, companyKeyOf, identityOfRound, insightLine, isDuplicateRound, mergeDuplicateRounds, scoreStartup, type RoundIdentity } from "../tools/jobhunt/funded-score.js";
import { digestKeyboard, type Button } from "../tools/jobhunt/funded-research-format.js";
import { exportFundedStartups, rankRows } from "./funded-export.js";
import { realResearchStore } from "../db/funded-research-queries.js";
import { realResearchDeps, runDailyResearch, runFundedWeeklySummary } from "./funded-research-run.js";
import { matchSponsor } from "../tools/jobhunt/sponsor-match.js";
import { getSponsorIndex } from "../tools/jobhunt/sponsor-registry.js";

export { rankRows };

const log = childLogger({ module: "funded-digest" });

/** A stored, unsent round older than this is dropped from the digest rather than sent late. */
export const UNSENT_MAX_AGE_DAYS = 7;
const DAY_MS = 24 * 3_600_000;

export interface FundedDigestDeps {
  readonly now: () => Date;
  readonly readFeeds: () => Promise<{ articles: FeedArticle[]; failures: FeedFailure[] }>;
  readonly model: ExtractModel;
  readonly store: FundedStore;
  readonly isSponsor: (company: string) => boolean;
  /** Resolves only when Telegram confirmed the message. */
  readonly send: (html: string, keyboard?: Button[][]) => Promise<void>;
  /** T-136: writes the shared file for the LinkedIn engine. Never throws. Absent in tests that do not cover it. */
  readonly exportFile?: (now: Date) => Promise<unknown>;
  /** T-135: researches the top rows after the digest was sent. Never throws. Absent in tests that do not cover it. */
  readonly research?: (ids: readonly string[]) => Promise<void>;
}

export interface FundedDigestResult {
  readonly kind: "digest" | "empty" | "failure";
  readonly text: string;
  readonly sentRows: number;
  readonly newRows: number;
  /** The rows named in the digest, best first (T-135 researches the top of this list). */
  readonly sentIds: readonly string[];
}

function identityOf(row: FundedStartupRow): RoundIdentity {
  return { companyKey: row.company_key, round: row.round, amountMillions: numberOrNull(row.amount_millions), currency: row.currency, announcedAt: row.announced_at };
}

function numberOrNull(value: string | null): number | null {
  if (value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function toDigestRow(row: FundedStartupRow): DigestRow {
  return {
    company: row.company, round: row.round, amountMillions: numberOrNull(row.amount_millions), currency: row.currency, country: row.country,
    whatItDoes: row.what_it_does, verdict: row.verdict, reason: row.reason, articleUrl: row.article_url, articleTitle: row.article_title,
  };
}

/** Store the new rounds from one run. Returns how many rows were inserted and which articles are now handled. */
async function storeOutcomes(deps: FundedDigestDeps, outcomes: readonly ArticleOutcome[], now: Date): Promise<{ inserted: number; seen: SeenEntry[] }> {
  const startups = outcomes.filter((o): o is Extract<ArticleOutcome, { status: "startup" }> => o.status === "startup");
  const rounds = mergeDuplicateRounds(startups.map((o) => o.round));
  const keys = [...new Set(rounds.map((r) => companyKeyOf(r.company)))];
  const known = (await deps.store.recentRounds(keys, new Date(now.getTime() - 2 * DEDUPE_WINDOW_DAYS * DAY_MS))).map(identityOf);
  let inserted = 0;
  for (const r of rounds) {
    const identity = identityOfRound(r);
    if (isDuplicateRound(identity, known)) continue;
    const score = scoreStartup({ country: r.country, sector: r.sector, round: r.round, isSponsor: deps.isSponsor(r.company) });
    const row: NewFundedStartup = {
      company: r.company, company_key: identity.companyKey, round: r.round, amount_millions: r.amountMillions === null ? null : String(r.amountMillions),
      currency: r.currency, country: r.country, what_it_does: r.whatItDoes, sector: r.sector, announced_at: r.announcedAt,
      article_url: r.article.url, article_title: r.article.title, source: r.article.source, verdict: score.verdict, reason: score.reason,
    };
    if (await deps.store.insertRound(row)) inserted += 1;
    known.push(identity);
  }
  // Marked handled only now, after every insert: a crash above leaves the articles unseen and the next run redoes them.
  const seen = outcomes.flatMap((o): SeenEntry[] => (o.status === "unhandled" ? [] : [{ key: o.article.key, title: o.article.title, outcome: o.status === "startup" ? "extracted" : o.status }]));
  return { inserted, seen };
}

/** One run: collect, extract, store, then send exactly one message. Throws only on a store failure. */
export async function runFundedDigest(deps: FundedDigestDeps): Promise<FundedDigestResult> {
  const now = deps.now();
  const { articles, failures } = await deps.readFeeds();
  const notices: string[] = [];
  let partial = "";
  if (failures.length > 0) log.warn({ failures }, "Some funding feeds failed; the others were read");
  if (articles.length === 0) notices.push(`no feed answered (${failures.slice(0, 3).map((f) => `${f.feed}: ${f.cause}`).join("; ") || "no feeds"})`);

  const candidates = selectCandidates(articles, now);
  const done = await deps.store.seenKeys(candidates.map((a) => a.key));
  const fresh = candidates.filter((a) => !done.has(a.key));
  let newRows = 0;
  if (fresh.length > 0) {
    const run = await extractAll(deps.model, fresh, now);
    if (run.failedBatches === run.batches) notices.push(`the model failed on every batch (${run.firstError ?? "no detail"})`);
    else if (run.failedBatches > 0) {
      log.warn({ failed: run.failedBatches, of: run.batches, firstError: run.firstError }, "Some extraction batches failed; those articles retry next run");
      partial = `${run.failedBatches} of ${run.batches} article batches could not be read and will be retried tomorrow.`;
    }
    const stored = await storeOutcomes(deps, run.outcomes, now);
    newRows = stored.inserted;
    await deps.store.markSeen(stored.seen);
  }

  const unsent = rankRows(await deps.store.unsentRows(new Date(now.getTime() - UNSENT_MAX_AGE_DAYS * DAY_MS))).slice(0, DIGEST_MAX_ROWS * 4);
  const notice = notices.length ? `Note: ${notices.join("; ")}.` : partial || null;
  if (unsent.length === 0) {
    const text = notices.length ? failureLine(notices.join("; ")) : [emptyDigestLine(), partial].filter(Boolean).join(" ");
    await deps.send(text);
    return { kind: notices.length ? "failure" : "empty", text, sentRows: 0, newRows, sentIds: [] };
  }
  const insight = insightLine(await deps.store.rowsSince(new Date(now.getTime() - INSIGHT_DAYS * DAY_MS)));
  const dateLabel = now.toLocaleDateString("en-GB", { day: "numeric", month: "short", timeZone: "UTC" });
  const rendered = renderDigest(unsent.map(toDigestRow), { dateLabel, insight, notice });
  const included = unsent.slice(0, rendered.included);
  await deps.send(rendered.text, digestKeyboard(included.map((r) => ({ id: r.id, company: r.company }))));
  await deps.store.markSent(included.map((r) => r.id), deps.now());
  return { kind: "digest", text: rendered.text, sentRows: rendered.included, newRows, sentIds: included.map((r) => r.id) };
}

/** The worker model chain with cost attribution, shared by the digest and the research (T-135). */
export const workerModel: ExtractModel = async (messages) => {
  const { invokeWorkerWithFallbacks } = await import("../agents/worker-invoke.js");
  return invokeWorkerWithFallbacks(messages, { attribution: { agent: "jobhunt", stage: "worker" } });
};

/** The real dependencies: live feeds, the worker model chain with cost attribution, the DB, the founder's chat. */
export function realFundedDigestDeps(): FundedDigestDeps {
  const store = realFundedStore();
  return {
    now: () => new Date(),
    readFeeds: () => readAllFeeds(),
    model: workerModel,
    store,
    isSponsor: (company) => sponsorCheck(company),
    send: founderOnlySend,
    exportFile: (now) => exportFundedStartups((since) => store.rowsSince(since), now),
    research: (ids) => runDailyResearch(ids, realResearchDeps(workerModel), founderOnlySend),
  };
}

/**
 * The founder's own chat (TELEGRAM_CHAT_ID), never the family jobs group (sendToJobsChat / JOBHUNT_CHAT_ID) and
 * never the second profile's chat. Link previews off: eight article links would otherwise unfurl one card.
 */
export async function founderOnlySend(html: string, keyboard?: Button[][]): Promise<void> {
  await sendMessageTo(env.TELEGRAM_CHAT_ID, html, { parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...(keyboard?.length ? { reply_markup: { inline_keyboard: keyboard } } : {}) });
}

function sponsorCheck(company: string): boolean {
  try {
    return matchSponsor(company, getSponsorIndex()).verdict === "sponsor";
  } catch (err) {
    log.warn({ err: (err as Error).message }, "Sponsor register unavailable; treating the company as not on it");
    return false; // allow-failopen: without the register a company is simply not a sponsor target; the NL country check still applies
  }
}

/** The cron entry: never throws. A failure that left the founder with nothing still reaches him as one line. */
export async function runFundedDigestJob(deps: FundedDigestDeps = realFundedDigestDeps()): Promise<FundedDigestResult | null> {
  let result: FundedDigestResult | null = null;
  try {
    result = await runFundedDigest(deps);
  } catch (err) {
    const cause = (err instanceof Error ? err.message : String(err)).slice(0, 140);
    log.error({ err: cause }, "Funded startups digest failed");
    try {
      await deps.send(failureLine(cause));
    } catch (sendErr) {
      log.error({ err: (sendErr as Error).message }, "Funded startups failure line also failed to send"); // allow-failopen: the cron log is the last resort
    }
  } finally {
    // T-136: whatever happened above (sent, empty, failed, Telegram threw), refresh the shared file. It never throws.
    await deps.exportFile?.(deps.now()).catch((err: unknown) => log.error({ err: String(err) }, "Funded startups export crashed")); // allow-failopen: the digest outcome matters more than the file
  }
  // T-135: only after the digest is out, and only for a digest that was sent. A failure here is logged and goes nowhere else.
  if (result?.kind === "digest" && deps.research) {
    await deps.research(result.sentIds).catch((err: unknown) => log.error({ err: String(err) }, "Funded startups research crashed")); // allow-failopen: the digest already reached him
  }
  return result;
}

/** T-135: the Monday line (found, researched, sent, replied) to the founder's own chat. Never throws. */
export async function runFundedWeeklySummaryJob(): Promise<void> {
  const store = realResearchStore();
  await runFundedWeeklySummary({ now: () => new Date(), activeSince: (since) => store.activeSince(since), send: (html) => founderOnlySend(html) });
}
