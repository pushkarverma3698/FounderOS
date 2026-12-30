/**
 * The daily 5 ready jobs: which ones (T-145, pure)
 * ================================================
 * From the open "do today" rows, the ones he can submit now: confirmed live, a tailored CV on file, an employer form
 * to open, never shown before. One role per company, best CV match first, 3 from the Netherlands and 2 from India,
 * then whatever is left fills up to 5.
 */

import type { JobApplication } from "../db/schema.js";
import { hasNoEmployerLink } from "../tools/jobhunt/aggregator-apply-url.js";
import { AGGREGATOR_ACCOUNTS } from "../tools/jobhunt/auto-send-rules.js";
import { parseAts } from "../tools/jobhunt/ats-record.js";
import { marketOf, type Market } from "../tools/jobhunt/brief-sections.js";
import { toPostingCountry } from "../tools/jobhunt/country.js";
import { sanitizeTelegramUrl } from "../tools/jobhunt/telegram-format.js";

export const READY_PER_DAY = 5;
const PER_MARKET: readonly (readonly [Market, number])[] = [["netherlands", 3], ["india", 2]];
/** A role confirmed open longer ago than this may have closed since. */
const LIVE_WITHIN_MS = 72 * 3_600_000;
const COMPANY_REST_MS = 7 * 86_400_000;
const MIN_SCORE = 0.35;
/** Two imaginary misses, so 1 skill of 1 does not beat 9 of 11. */
const SCORE_SMOOTHING = 2;
const SPONSOR_BONUS = 0.1;
/** A form without a bot check is one he can finish from the card; a middleman's listing rarely reaches the employer. */
const EASY_FORM_BONUS = 0.1;
const MIDDLEMAN_PENALTY = 0.15;

/** Every role already shown, by row id. */
export type ShownJobs = Readonly<Record<string, { readonly at: string; readonly company: string; /** Sent right after a sweep (T-155), which has its own daily cap. */ readonly via?: "fresh" }>>;

const companyKey = (name: string): string => name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, "");
export const readyMarket = (row: Pick<JobApplication, "country">): Market => marketOf(toPostingCountry(row.country));

/** 0 to about 1: the share of the posting's skills the CV has, plus a little for a licensed Dutch sponsor. */
export function readyScore(row: JobApplication): number {
  const ats = parseAts(row.ats_json);
  if (!ats || ats.matchedSkills.length === 0) return 0;
  const share = ats.matchedSkills.length / (ats.matchedSkills.length + ats.missingSkills.length + SCORE_SMOOTHING);
  return share + (readyMarket(row) === "netherlands" && row.sponsor_verdict === "sponsor" ? SPONSOR_BONUS : 0);
}

/** Order only: how good a match is decides whether it is shown, how easy it is to send decides when. */
const rankScore = (row: JobApplication, score: number): number =>
  score + (row.apply_lane === "auto" || row.apply_lane === "needs_you" ? EASY_FORM_BONUS : 0) - (AGGREGATOR_ACCOUNTS.has(companyKey(row.company)) ? MIDDLEMAN_PENALTY : 0);

function canSubmitToday(row: JobApplication, now: Date): boolean {
  const checked = row.liveness_checked_at?.getTime() ?? 0;
  return (
    row.stage === "screened" && !row.applied_at && !row.skipped_at &&
    row.liveness === "live" && now.getTime() - checked <= LIVE_WITHIN_MS &&
    row.tailor_status === "tailored" && Boolean(row.tailored_cv_s3_key) &&
    sanitizeTelegramUrl(row.url) !== null && !hasNoEmployerLink(row.url) &&
    !(row.apply_lane_reason ?? "").startsWith("auto-sent")
  );
}

/** Every role that may be shown now, best first, one per company. */
export function rankReadyJobs(rows: readonly JobApplication[], shown: ShownJobs, now: Date): JobApplication[] {
  const used = new Set(
    Object.values(shown).filter((s) => now.getTime() - Date.parse(s.at) < COMPANY_REST_MS).map((s) => companyKey(s.company)),
  );
  return rows
    .filter((row) => !(row.id in shown) && canSubmitToday(row, now))
    .map((row) => ({ row, score: readyScore(row) }))
    .filter(({ score }) => score >= MIN_SCORE)
    .map(({ row, score }) => ({ row, score: rankScore(row, score) }))
    .sort((a, b) => b.score - a.score || (a.row.brief_rank ?? Infinity) - (b.row.brief_rank ?? Infinity) || a.row.id.localeCompare(b.row.id))
    .filter(({ row }) => {
      const key = companyKey(row.company);
      if (used.has(key)) return false;
      used.add(key);
      return true;
    })
    .map(({ row }) => row);
}

/** Prepare up to 5 in market order. A role that cannot be prepared (null) gives its place to the next one. */
export async function fillReadyJobs<T>(ranked: readonly JobApplication[], prepare: (row: JobApplication) => Promise<T | null>): Promise<T[]> {
  const packs: T[] = [];
  const tried = new Set<string>();
  const take = async (pool: readonly JobApplication[], max: number): Promise<void> => {
    let taken = 0;
    for (const row of pool) {
      if (taken >= max || packs.length >= READY_PER_DAY) return;
      if (tried.has(row.id)) continue;
      tried.add(row.id);
      const pack = await prepare(row);
      if (pack === null) continue;
      packs.push(pack);
      taken += 1;
    }
  };
  for (const [market, max] of PER_MARKET) await take(ranked.filter((row) => readyMarket(row) === market), max);
  await take(ranked, READY_PER_DAY);
  return packs;
}
