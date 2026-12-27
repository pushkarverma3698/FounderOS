/**
 * Auto-send: may this prepared row go out without a tap? (ADR-018 amendment 2026-11-15)
 * ===================================================================================
 * PURE, no browser, no database, no clock of its own: every branch is a unit test
 * (tests/unit/jobhunt/auto-send-rules.test.ts). Founder rule: "send without a tap when the form has no bot
 * check, every answer is one I approved, and the limits allow it."
 *
 * The first refusal wins and says why. Order: switches, lane, bot check, unanswered questions, answer sources,
 * the daily cap, the per-company cooldown. A refusal never sends anything.
 */

import type { FormPlanSummary } from "./form-filled.js";
import { isTrustedAnswer } from "./answer-source.js";
import type { LaneVerdict } from "./apply-lane.js";
import { normaliseCompanyName } from "./sponsor-match.js";

export const DEFAULT_DAILY_CAP = 10;
export const COMPANY_COOLDOWN_DAYS = 30;
/** Normalised company names that are an aggregator's own ATS account, not an employer. */
const AGGREGATOR_ACCOUNTS: ReadonlySet<string> = new Set(["jobgether"]);
const DAY_MS = 24 * 60 * 60 * 1000;
/** Matches apply-lane.ts: a cover-letter question is the one required field auto-send fills itself. */
const LETTER_QUESTION = /cover letter|motivation|motivatie|sollicitatiebrief/i;

export interface AutoSendVerdict extends LaneVerdict {
  /** The plan summary of the prepared form; absent when the form could not be prepared. */
  readonly summary?: FormPlanSummary;
}

export interface AutoSendLimits {
  /** `AUTO_APPLY_SEND=on`. */
  readonly envOn: boolean;
  /** This profile's runtime switch (`/autoapply on`). Both must be on. */
  readonly runtimeOn: boolean;
  readonly dailyCap: number;
  readonly now: Date;
}

export interface AutoSendHistory {
  /** Auto-send attempts for this profile since the start of today (UTC), confirmed or not. */
  readonly sentToday: number;
  /** Every application this profile applied to or auto-sent in the cooldown window. */
  readonly recent: readonly { readonly company: string; readonly at: Date; readonly url?: string | null }[];
}

/** What the send path reports back to the shadow pass (the gateway's richer outcome satisfies it). */
export interface AutoSendOutcomeLite {
  readonly kind: "sent" | "no-letter" | "skipped";
  /** For `sent`: how the click ended. `failed` and `refused` mean nothing went out (T-57). */
  readonly result?: "confirmed" | "unconfirmed" | "failed" | "code-needed" | "refused";
  readonly detail: string;
}

export type AutoSendDecision = { readonly ok: true } | { readonly ok: false; readonly reason: string };

/** T-72: unset or empty means ON (standing approval); an explicit "off" (or anything but "on") is the kill switch. */
export function envDefaultOn(value: string | undefined): boolean {
  const v = (value ?? "").trim().toLowerCase();
  return v === "" || v === "on";
}

export function dailyCapFrom(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number.parseInt(env["AUTO_APPLY_DAILY_CAP"] ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_DAILY_CAP;
}

export function autoSendEnvOn(env: NodeJS.ProcessEnv = process.env): boolean {
  return envDefaultOn(env["AUTO_APPLY_SEND"]);
}

/** A required cover-letter question the form shows: the send path must produce a clean letter or not send. */
export function letterIsRequired(summary: FormPlanSummary): boolean {
  return summary.requiredUnanswered.some((q) => LETTER_QUESTION.test(q.label));
}

/** T-85: the posting's identity. Host lowercased, query, fragment and trailing slash dropped; null when not an http(s) URL. */
export function postingKey(url: string | null | undefined): string | null {
  try {
    const u = new URL((url ?? "").trim());
    if (u.protocol !== "https:" && u.protocol !== "http:") return null;
    return `${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, "")}`;
  } catch {
    return null;
  }
}

const no = (reason: string): AutoSendDecision => ({ ok: false, reason });

export function canAutoSend(
  row: { readonly company: string; readonly url?: string | null },
  verdict: AutoSendVerdict,
  limits: AutoSendLimits,
  history: AutoSendHistory,
): AutoSendDecision {
  if (!limits.envOn) return no("AUTO_APPLY_SEND is off");
  if (!limits.runtimeOn) return no("/autoapply is off for this profile");
  if (verdict.lane !== "auto") return no(`lane is ${verdict.lane}, not auto`);
  const summary = verdict.summary;
  if (!summary) return no("no prepared form to send");
  if (summary.hasCaptcha) return no("the form has a bot check");
  const open = summary.requiredUnanswered.filter((q) => !LETTER_QUESTION.test(q.label));
  if (open.length > 0) return no(`${open.length} required question(s) unanswered`);
  const untrusted = summary.filledAnswers.filter((a) => !isTrustedAnswer(a));
  if (untrusted.length > 0) return no(`${untrusted.length} filled answer(s) not from the profile, dossier or approved answers: ${untrusted.map((a) => a.label).join("; ")}`);
  if (history.sentToday >= limits.dailyCap) return no(`daily cap reached (${history.sentToday} of ${limits.dailyCap})`);
  const since = limits.now.getTime() - COMPANY_COOLDOWN_DAYS * DAY_MS;
  // T-85: one employer posting is applied to once, whatever spelling of the company the row carries.
  const posting = postingKey(row.url);
  if (posting !== null && history.recent.some((r) => r.at.getTime() >= since && postingKey(r.url) === posting)) {
    return no(`already applied to this posting within ${COMPANY_COOLDOWN_DAYS} days`);
  }
  const company = normaliseCompanyName(row.company);
  if (company === "") return no("company name is empty, so the 30-day check cannot run");
  // T-131: an aggregator's account posts for many employers, so only the posting check above can tell its roles apart.
  if (posting !== null && AGGREGATOR_ACCOUNTS.has(company)) return { ok: true };
  const hit = history.recent.find((r) => r.at.getTime() >= since && normaliseCompanyName(r.company) === company);
  if (hit) return no(`already applied to this company within ${COMPANY_COOLDOWN_DAYS} days`);
  return { ok: true };
}
