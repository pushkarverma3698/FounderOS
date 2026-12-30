/**
 * Shadow apply: which rows to prepare, and which lane each prepared form lands in
 * ===============================================================================
 * PURE, no browser and no database, so every branch is a unit test (tests/unit/jobhunt/apply-lane.test.ts).
 *
 *   auto      no bot check, every required field answered: a later PR may click Submit on its own.
 *   needs_you no bot check, but a question only he can answer, or an emailed confirmation code.
 *   hand_off  a bot check, Workday, an unsupported or expired page, a page with no form: he applies by hand.
 *
 * The cover letter is a paid model call, so shadow runs never write one (SHADOW_LETTER_NOTE says so on every
 * auto row). A cover-letter question therefore does not push a row to needs_you: the letter is the one part
 * auto-send would generate itself.
 */

import type { FormPlanSummary } from "./form-filled.js";
import type { FormPlatform } from "./form-platform.js";
import { labelMatches } from "./form-brain.js";
import { classifyFormUrl } from "./form-platform.js";
import { parseGates } from "./gates.js";
import { isHcaptchaAutosendHostAllowed } from "./captcha-detect.js";
import { MAC_ROW_WINDOW_MS } from "./mac-worker-rules.js";

export type ApplyLane = "auto" | "needs_you" | "hand_off";

export interface LaneVerdict {
  readonly lane: ApplyLane;
  readonly reason: string;
}

export type LaneInput =
  | { readonly kind: "prepared"; readonly platform: FormPlatform; readonly summary: FormPlanSummary }
  | { readonly kind: "failed"; readonly reason: string; readonly platform: FormPlatform | null };

export const SHADOW_LETTER_NOTE = "letter skipped in shadow";
const MAX_LISTED_QUESTIONS = 5;
const MAX_LABEL_CHARS = 70;
const LETTER_QUESTION = /cover letter|motivation|motivatie|sollicitatiebrief/i;
const BOT_CHECK = /datadome|captcha|bot check|bot-check|turnstile|cloudflare/i;
const EXPIRED = /expired|no longer (?:available|accepting|takes)|position (?:has been )?filled/i;

const clip = (text: string): string => (text.length > MAX_LABEL_CHARS ? `${text.slice(0, MAX_LABEL_CHARS - 1)}…` : text);

function failedVerdict(reason: string): LaneVerdict {
  if (BOT_CHECK.test(reason)) return { lane: "hand_off", reason: `Bot check blocks automation: ${reason}` };
  if (/workday/i.test(reason)) return { lane: "hand_off", reason: `Workday: ${reason}` };
  if (EXPIRED.test(reason)) return { lane: "hand_off", reason: `Expired: ${reason}` };
  return { lane: "hand_off", reason: `Form not usable: ${reason}` };
}

/**
 * A form read as nothing (0 filled), or one where name, email or a CV upload stayed empty, is a misread, not a sendable
 * form (T-96: "0 of 1 fields filled" went to auto). Returns the reason, or null when the essentials are in. The
 * per-field check runs only when the summary carries the form's fields (formFields).
 */
function unfilledEssential(summary: FormPlanSummary): string | null {
  if (summary.filled === 0) return `Form read as ${summary.filled} of ${summary.total} fields filled; name and email were not matched, so it is not sendable`;
  const fields = summary.formFields ?? [];
  const empty = (match: (label: string) => boolean): string | undefined => {
    const hits = fields.filter((f) => match(f.label));
    return hits.length > 0 && hits.every((f) => !f.value) ? hits[0]!.label : undefined;
  };
  const gaps = [
    ["email", empty((l) => labelMatches(l, "email"))],
    ["name", empty((l) => labelMatches(l, "firstName") || labelMatches(l, "lastName") || labelMatches(l, "fullName"))],
    ["CV upload", fields.find((f) => f.fieldType === "file" && labelMatches(f.label, "resume") && !f.value)?.label],
  ] as const;
  const open = gaps.filter(([, label]) => label !== undefined);
  return open.length === 0 ? null : `${open.map(([what, label]) => `${what} (${label}) not filled`).join("; ")}; it is not sendable`;
}

/** The lane for one prepared (or failed) form. Every reason names the specific cause. */
export function routeLane(input: LaneInput): LaneVerdict {
  if (input.kind === "failed") return failedVerdict(input.reason);
  const { summary, platform } = input;
  if (summary.hasCaptcha) {
    // The vendor label is in the reason so the Mac worker lease (mac-worker-rules.ts: captcha|bot check|turnstile) still matches.
    const named = summary.captchaVendor ? `Bot check on the form (${summary.captchaVendor})` : "CAPTCHA or reCAPTCHA widget on the form";
    const flag = summary.captchaProbe
      ? summary.captchaProbe.vendor === "turnstile"
        ? "n/a"
        : summary.captchaProbe.flagOn
          ? "on"
          : "off"
      : "";
    const probe = summary.captchaProbe
      ? ` [vendor=${summary.captchaProbe.vendor}, visibleChallenge=${summary.captchaProbe.visibleChallenge}, flag=${flag}]`
      : "";
    return { lane: "hand_off", reason: `${named}; a person has to solve it${probe}` };
  }
  const letterQuestions = summary.requiredUnanswered.filter((q) => LETTER_QUESTION.test(q.label));
  const questions = summary.requiredUnanswered.filter((q) => !LETTER_QUESTION.test(q.label));
  if (questions.length > 0) {
    const listed = questions.slice(0, MAX_LISTED_QUESTIONS).map((q) => clip(q.label)).join("; ");
    const more = questions.length > MAX_LISTED_QUESTIONS ? ` (+${questions.length - MAX_LISTED_QUESTIONS} more)` : "";
    return { lane: "needs_you", reason: `${questions.length} required question(s) unanswered: ${listed}${more}` };
  }
  if (platform === "greenhouse") {
    return { lane: "needs_you", reason: "Greenhouse emails a confirmation code at submit; you type it in" };
  }
  const missing = unfilledEssential(summary);
  if (missing) return { lane: "needs_you", reason: missing };
  const letter = letterQuestions.length > 0 ? `cover letter field present, ${SHADOW_LETTER_NOTE}` : `no cover letter field, ${SHADOW_LETTER_NOTE}`;
  return { lane: "auto", reason: `${summary.filled} of ${summary.total} fields filled, no required question open, ${summary.invisibleBotCheck ? `only an invisible ${summary.invisibleBotCheck} (no visible challenge)` : "no bot check"}; ${letter}` };
}

/** The slice of a job_applications row the selection rule reads. */
export interface LaneCandidateRow {
  readonly gate_json: string | null;
  readonly created_at: Date | null;
  readonly applied_at: Date | null;
  readonly skipped_at: Date | null;
  readonly liveness: string;
  readonly apply_lane_at: Date | null;
  /** When the employer published it; the posting-age window reads this first (T-51). */
  readonly posted_at?: Date | null;
  /** 0-1 CV fit as stored (numeric text); ranks the batch best-first (T-51). */
  readonly fit_score?: string | null;
  /** A row that already has a lane is never re-picked (T-51). */
  readonly apply_lane?: string | null;
  /** Read only to spot a row held for the resolved-send flag (T-87). */
  readonly apply_lane_reason?: string | null;
  readonly url?: string | null;
  /** Read only to keep a row the Mac or Claude lane ever touched out of the bot-check reopen (T-103). */
  readonly mac_result?: string | null;
  readonly mac_lease_until?: Date | null;
  readonly mac_attempts?: number | null;
}

/** Marker the shadow pass appends to an auto row it held because AUTO_APPLY_SEND_RESOLVED was off (T-87). */
export const HELD_RESOLVED_MARK = "not auto-sent: resolved from an aggregator";

/** Appended to a bot-check hand_off reason once the row was re-opened, so it is re-opened exactly once (T-103). */
export const RECHECKED_MARK = "rechecked";
/** Which bot-check hand-offs to re-open: only a vendor whose auto-send flag is on (hCaptcha also needs an allowed host). */
export interface BotCheckReopen {
  readonly hcaptcha: boolean;
  readonly recaptcha: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/**
 * True when the Mac/Claude lane ever touched the row: any `mac_result` (submitted, unconfirmed, filled...), a live
 * lease, or a lease attempt. Such a row may already be sent, so it is never re-opened or auto-sent (T-103).
 */
export function macTouched(row: Pick<LaneCandidateRow, "mac_result" | "mac_lease_until" | "mac_attempts">, now: Date): boolean {
  if (row.mac_result) return true;
  if ((row.mac_attempts ?? 0) > 0) return true;
  return !!row.mac_lease_until && row.mac_lease_until.getTime() > now.getTime();
}

/** A pre-flag bot-check hand_off row that is re-opened once: a vendor whose flag is on, never marked, no Mac history, past the Mac window. */
export function isRecheckableBotCheck(row: LaneCandidateRow, now: Date, scope: BotCheckReopen): boolean {
  if (row.apply_lane !== "hand_off") return false;
  const reason = row.apply_lane_reason ?? "";
  if (reason.includes(RECHECKED_MARK) || macTouched(row, now)) return false;
  const hc = scope.hcaptcha && /hcaptcha/i.test(reason) && isHcaptchaAutosendHostAllowed(row.url, scope.env);
  const rc = scope.recaptcha && /recaptcha enterprise/i.test(reason);
  if (!hc && !rc) return false;
  return !!row.apply_lane_at && now.getTime() - row.apply_lane_at.getTime() >= MAC_ROW_WINDOW_MS;
}

/** A claim stamp blocks a second open of the same form for this long. */
export const LANE_WINDOW_MS = 24 * 60 * 60 * 1000;
/** A row stays in the lane while its posting is at most this old (T-51; was 24h of created_at). */
export const POSTING_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;

/** T-158: a row verified `live` stays in the lane this long (most NL roles stay open 4-8 weeks); any other liveness keeps the 7 days. */
export const LIVE_POSTING_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** Posting age anchor: the employer's date when known, else when we first saw it. */
export function postingAnchor(row: Pick<LaneCandidateRow, "posted_at" | "created_at">): Date | null {
  return row.posted_at ?? row.created_at;
}

/**
 * Should this row be opened and routed now? Every gate is a recorded pass (a row with no `gate_json` is
 * legacy: its statuses were never stored, so it is not a yes), posted in the last 7 days (30 when liveness is live, T-158), not applied or
 * skipped, not known expired, with no lane yet, and not claimed in the last 24h. Not gated on brief_section.
 */
export function isShadowCandidate(row: LaneCandidateRow, now: Date, reopenHeld = false, reopenBotChecks: BotCheckReopen | false = false): boolean {
  const { gates, legacy } = parseGates({ gate_json: row.gate_json });
  if (legacy || gates.length === 0 || gates.some((g) => g.status !== "pass")) return false;
  const anchor = postingAnchor(row);
  const window = row.liveness === "live" ? LIVE_POSTING_WINDOW_MS : POSTING_WINDOW_MS;
  if (!anchor || now.getTime() - anchor.getTime() > window) return false;
  // T-87: an auto row held for the resolved-send flag is re-opened once that flag is on; any other laned row never is.
  const heldAuto = reopenHeld && row.apply_lane === "auto" && (row.apply_lane_reason ?? "").endsWith(`; ${HELD_RESOLVED_MARK}`);
  const recheck = !!reopenBotChecks && isRecheckableBotCheck(row, now, reopenBotChecks);
  if (row.apply_lane && !heldAuto && !recheck) return false;
  if (row.applied_at || row.skipped_at || row.liveness === "expired") return false;
  return !row.apply_lane_at || now.getTime() - row.apply_lane_at.getTime() >= LANE_WINDOW_MS;
}

/**
 * The rows one pass handles, best fit first, then oldest (closest to leaving the 7-day window). Rows that need no
 * browser (Workday, aggregators, any unsupported host) are all taken: they are routed from the URL alone and
 * never use a slot. Rows that open a browser fill at most `browserSlots`.
 */
function fitOf(r: Pick<LaneCandidateRow, "fit_score">): number {
  const n = r.fit_score == null ? NaN : Number(r.fit_score);
  return Number.isFinite(n) ? n : -1;
}

export function selectShadowBatch<R extends LaneCandidateRow & { readonly url: string | null }>(
  rows: readonly R[],
  now: Date,
  browserSlots: number,
  reopenHeld = false,
  reopenBotChecks: BotCheckReopen | false = false,
): R[] {
  const oldestFirst = rows
    .filter((r) => isShadowCandidate(r, now, reopenHeld, reopenBotChecks))
    .sort((a, b) => fitOf(b) - fitOf(a) || (postingAnchor(a)?.getTime() ?? 0) - (postingAnchor(b)?.getTime() ?? 0));
  let slots = Math.max(0, browserSlots);
  return oldestFirst.filter((r) => {
    if (!classifyFormUrl(r.url ?? "").supported) return true;
    if (slots <= 0) return false;
    slots -= 1;
    return true;
  });
}
