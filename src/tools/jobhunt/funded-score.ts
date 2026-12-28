/**
 * FounderOS - scoring and de-duplication of funded startups (T-132)
 * =================================================================
 * Pure functions over already-extracted rounds: no I/O, no clock, no model. The collector (funded-store.ts) and
 * the runner (src/jobs/funded-digest.ts) feed them plain data.
 */

import type { FundedVerdict } from "../../db/funded-startups-schema.js";
import type { ExtractedRound } from "./funded-extract.js";
import { normaliseCompanyName } from "./sponsor-match.js";

/** Two rounds of one company announced within this many days are the same round unless they clearly differ. */
export const DEDUPE_WINDOW_DAYS = 60;
/** Amounts within this fraction of each other, in one currency, count as the same amount. */
export const SAME_AMOUNT_TOLERANCE = 0.05;
/** The country the job target gate looks for. */
export const TARGET_COUNTRY = "NL";
/** Rounds early enough to be a client lead. */
export const LEAD_ROUNDS: readonly string[] = ["pre-seed", "seed", "series-a"];

export interface ScoreInput {
  readonly country: string | null;
  readonly sector: string | null;
  readonly round: string | null;
  /** The company is on the IND recognised-sponsor register. */
  readonly isSponsor: boolean;
  /** Round size in millions of `currency`; used only to flag a doubtful amount. */
  readonly amountMillions?: number | null;
  readonly currency?: string | null;
}

/** Usual top of a round per stage, in millions of USD. A round above 10 times this is flagged, not dropped. */
export const STAGE_TOP_USD_MILLIONS: Readonly<Record<string, number>> = { "pre-seed": 3, seed: 10, "series-a": 40 };
export const DOUBTFUL_FACTOR = 10;
/** Rough millions-of-USD per unit of currency. Only used for the doubtful flag; an unknown currency is never flagged. */
const USD_PER_UNIT: Readonly<Record<string, number>> = {
  USD: 1, EUR: 1.1, GBP: 1.3, CHF: 1.1, SEK: 0.095, DKK: 0.15, NOK: 0.09, INR: 0.012, AUD: 0.65, CAD: 0.73, SGD: 0.75,
  BRL: 0.18, MXN: 0.05, NGN: 0.0007, ZAR: 0.055, KES: 0.0077, AED: 0.27, CNY: 0.14, JPY: 0.0065, IDR: 0.00006,
};

function doubtfulNote(input: ScoreInput): string {
  const top = input.round ? STAGE_TOP_USD_MILLIONS[input.round] : undefined;
  const fx = input.currency ? USD_PER_UNIT[input.currency.toUpperCase()] : undefined;
  if (top === undefined || fx === undefined || input.amountMillions == null) return "";
  return input.amountMillions * fx > top * DOUBTFUL_FACTOR ? ` Doubtful: the amount is over ${DOUBTFUL_FACTOR} times the usual top for ${input.round}; check the article.` : "";
}

export interface Score {
  readonly verdict: FundedVerdict;
  readonly reason: string;
}

const SECTOR_LABEL: Readonly<Record<string, string>> = { ai: "AI", software: "software", dev_tool: "developer tools" };

/**
 * Job target: based in the Netherlands, or on the IND register, and building AI or software.
 * Client lead: AI, developer tools or software, pre-seed to Series A, anywhere (AI and developer tools rank first, see rankRows). Job target wins when both fit (and says so).
 * Skip otherwise, with the reason.
 */
export function scoreStartup(input: ScoreInput): Score {
  const sector = input.sector ?? "other";
  const label = SECTOR_LABEL[sector];
  const isNl = input.country === TARGET_COUNTRY;
  const isLeadSector = sector === "ai" || sector === "dev_tool";
  const isLeadRound = input.round !== null && LEAD_ROUNDS.includes(input.round);
  const where = isNl ? "Based in the Netherlands" : input.isSponsor ? "On the IND recognised-sponsor register" : null;

  if (where && label) {
    const lead = isLeadSector && isLeadRound ? ", and also fits as a Turicks client lead" : "";
    // Only the register proves a company can sponsor; a Dutch address does not.
    const visa = input.isSponsor ? "a possible employer who can sponsor a visa" : "a possible employer, but not found on the visa sponsor register";
    return { verdict: "job_target", reason: `${where} and it builds ${label}: ${visa}${lead}.` };
  }
  if (label && isLeadRound) {
    return { verdict: "client_lead", reason: `${label} company at ${input.round} stage: early enough to need a software partner.${doubtfulNote(input)}` };
  }
  const why = !label ? "it is not an AI or software company" : "its round is not pre-seed to Series A";
  return { verdict: "skip", reason: `Skipped: ${why}.` };
}

export interface RoundIdentity {
  readonly companyKey: string;
  readonly round: string | null;
  readonly amountMillions: number | null;
  readonly currency: string | null;
  readonly announcedAt: Date;
}

const DAY_MS = 24 * 3_600_000;

/**
 * Is `a` the same company round as `b`? Same company inside the window, then:
 *  - both name a round: same only if the names match (a later round is a new row);
 *  - else both name an amount: same only if the currency matches and the amounts are close;
 *  - else nothing tells them apart: same, so one funding story is not sent twice.
 */
export function isSameRound(a: RoundIdentity, b: RoundIdentity, windowDays: number = DEDUPE_WINDOW_DAYS): boolean {
  if (a.companyKey !== b.companyKey) return false;
  if (Math.abs(a.announcedAt.getTime() - b.announcedAt.getTime()) > windowDays * DAY_MS) return false;
  const namedA = a.round !== null && a.round !== "other";
  const namedB = b.round !== null && b.round !== "other";
  if (namedA && namedB) return a.round === b.round;
  if (a.amountMillions !== null && b.amountMillions !== null) {
    if (a.currency !== b.currency) return false;
    return Math.abs(a.amountMillions - b.amountMillions) <= Math.max(a.amountMillions, b.amountMillions) * SAME_AMOUNT_TOLERANCE;
  }
  return true;
}

/** The identity used to find one company again: its normalised name, or the lowercased name when that is empty. */
export function companyKeyOf(company: string): string {
  return normaliseCompanyName(company) || company.toLowerCase().trim();
}

export function identityOfRound(r: ExtractedRound): RoundIdentity {
  return { companyKey: companyKeyOf(r.company), round: r.round, amountMillions: r.amountMillions, currency: r.currency, announcedAt: r.announcedAt };
}

/**
 * Fold same-round articles of ONE run into one record. The first article stays the record's link (the caller
 * puts direct publisher links first); fields it lacks (round, amount, country, sector, blurb) are filled from
 * the later articles, so a headline without the round name does not hide "seed" from the scoring.
 */
export function mergeDuplicateRounds(rounds: readonly ExtractedRound[]): ExtractedRound[] {
  const out: ExtractedRound[] = [];
  for (const r of rounds) {
    const at = out.findIndex((m) => isSameRound(identityOfRound(m), identityOfRound(r)));
    if (at < 0) {
      out.push(r);
      continue;
    }
    const m = out[at]!;
    const takeAmount = m.amountMillions === null && r.amountMillions !== null;
    out[at] = {
      ...m,
      round: m.round ?? r.round,
      amountMillions: takeAmount ? r.amountMillions : m.amountMillions,
      currency: takeAmount ? r.currency : m.currency,
      country: m.country ?? r.country,
      whatItDoes: m.whatItDoes ?? r.whatItDoes,
      sector: m.sector ?? r.sector,
    };
  }
  return out;
}

export function isDuplicateRound(candidate: RoundIdentity, existing: readonly RoundIdentity[]): boolean {
  return existing.some((e) => isSameRound(candidate, e));
}

export interface InsightRow {
  readonly verdict: FundedVerdict;
  readonly country: string | null;
  readonly sector: string | null;
}

/** Days of stored rows the insight line summarises. */
export const INSIGHT_DAYS = 7;

/** One line computed only from stored rows. Null when there are too few rows to say anything. */
export function insightLine(rows: readonly InsightRow[]): string | null {
  if (rows.length < 3) return null;
  const nl = rows.filter((r) => r.country === TARGET_COUNTRY).length;
  const counts = new Map<string, number>();
  for (const r of rows) if (r.sector && SECTOR_LABEL[r.sector]) counts.set(r.sector, (counts.get(r.sector) ?? 0) + 1);
  const top = [...counts.entries()].sort((x, y) => y[1] - x[1] || x[0].localeCompare(y[0]))[0];
  const targets = rows.filter((r) => r.verdict === "job_target").length;
  const leads = rows.filter((r) => r.verdict === "client_lead").length;
  const topPart = top ? `; most are ${SECTOR_LABEL[top[0]]} (${top[1]})` : "";
  return `Last ${INSIGHT_DAYS} days: ${rows.length} funded startups tracked, ${nl} in the Netherlands${topPart}; ${targets} job targets and ${leads} client leads.`;
}
