/**
 * Daily apply scoreboard (pure)
 * =============================
 * Rows in, one struct out, then one formatter. The DB reads live in src/db/apply-scoreboard-queries.ts.
 * Funnel for one profile and one day: caught -> routed within 2h -> filled -> tried -> confirmed, plus founder
 * clicks, failures with their reasons, and what still waits by lane. Senders that write no data yet (Mac worker,
 * Claude-filled) are left out rather than shown as a made-up 0.
 */

import { esc } from "./telegram-format.js";
import { sendableScoreboardLines, type SendableRates } from "./sendable-rate.js";
import { offTrackScoreboardLine, type OffTrackSummary } from "./off-track-sample.js";
import { AUTO_SEND_FAILED_MARK } from "./shadow-apply-report.js";

export const APIFY_OFF_SCOREBOARD_LINE = "Apify sources: off (token rejected)";
export const TARGET_LINE = "target 35–40 confirmed/day";
export const ROUTE_WITHIN_MS = 2 * 60 * 60 * 1000;
export const SCOREBOARD_MESSAGE_MAX_CHARS = 3500;
/** Marker shadow-apply.ts writes into `apply_lane_reason` when an `auto` row is refused before send. */
export const NOT_AUTO_SENT_MARKER = "not auto-sent:";
const MAX_REASON_CHARS = 80;

export interface AutoLaneReasonRow {
  readonly apply_lane: string | null;
  /** Stored lane reason (read to group `auto` rows refused or crashed before send, T-110). */
  readonly apply_lane_reason?: string | null;
}

export interface CaughtRow extends AutoLaneReasonRow {
  readonly created_at: Date | null;
  readonly apply_lane_at: Date | null;
}

export type SubmitVia = "telegram" | "miniapp" | "auto" | "by-hand" | string;

export interface ScoreboardInput {
  /** Rows first seen today. */
  readonly caught: readonly CaughtRow[];
  /** `auto` rows whose lane was recorded today (`apply_lane_at` in `[start, end)`), including rows created on an earlier day (T-110). Absent: falls back to `caught`. */
  readonly routedAutoToday?: readonly AutoLaneReasonRow[];
  /** Lane of every open row still waiting on a person. */
  readonly waitingLanes: readonly (string | null)[];
  /** Auto-send attempt rows written today (the click happened or was about to). */
  readonly attempts: number;
  /** job_application_submitted rows today (written only on a confirmed send), with how it was sent. */
  readonly submitted: readonly { readonly via: SubmitVia | null; /** "email-autoread" or "typed" when an emailed code was needed. */ readonly codeVia?: string | null }[];
  /** job_auto_send_result rows today. */
  readonly results: readonly { readonly result: string; readonly detail: string }[];
  /** Lane of every aggregator row the shadow pass resolved to an employer URL today (T-35). Absent: none. */
  readonly aggregatorLanes?: readonly (string | null)[];
  /** Short reason of every tailoring failure the shadow pass recorded today (T-42). Absent: none. */
  readonly tailorFailures?: readonly string[];
  /** job_tailor_done audit rows written today (T-53). Absent: 0. */
  readonly tailoredCount?: number;
  /** Sum of today's jobhunt worker rows in ai_call_costs, the ledger the tailor calls write to (T-53). Absent: not measured. */
  readonly tailorCostUsd?: number;
  /** Aggregator rows left out today for lack of an employer link (T-42). Absent: 0. */
  readonly aggregatorDropped?: number;
  /** Measured sendable rate per platform over the last 30 days (T-54). Absent: not printed. */
  readonly sendableRates?: SendableRates;
  /** Newest off-track title check of the last 7 days (T-63). Absent: not printed. */
  readonly offTrackCheck?: OffTrackSummary | null;
  /** True while the Apify token is rejected (T-114). Absent: not printed. */
  readonly apifyOff?: boolean;
}

export interface Scoreboard {
  readonly caught: number;
  readonly routedWithin2h: number;
  readonly filled: number;
  /** Breakdown of `filled` (caught rows routed auto or needs_you) so `filled → sent` loss is visible (T-110). */
  readonly filledBy: { readonly auto: number; readonly needsYou: number };
  /** `auto` rows routed today whose reason records why auto-send did not run or crashed before send, grouped by reason, biggest first (T-110). */
  readonly notAutoSent: readonly { readonly reason: string; readonly count: number }[];
  readonly sent: number;
  readonly sentBy: { readonly vps: number; readonly afterClick: number; readonly byHand: number };
  readonly confirmed: number;
  /** Rows the founder marked applied himself (/applied, "I applied", hand-off page): audited, but nothing was sent (T-43). */
  readonly selfReported: number;
  /** Confirmed sends that needed an emailed code: read from Gmail vs typed by the founder. */
  readonly codes: { readonly auto: number; readonly typed: number };
  readonly clicks: number;
  readonly failed: readonly { readonly reason: string; readonly count: number }[];
  readonly waiting: { readonly needsYou: number; readonly handOff: number };
  /** Aggregator rows that reached an employer form today, and how many of those the pass filled. */
  readonly aggregator: { readonly reachedForm: number; readonly filled: number; readonly dropped: number };
  /** Tailoring failures today by reason, biggest first (T-42). */
  readonly tailorFailed: readonly { readonly reason: string; readonly count: number }[];
  /** CVs tailored today (T-53). */
  readonly tailored: number;
  /** LLM cost today from the ledger, or null when it was not measured (T-53). */
  readonly tailorCostUsd: number | null;
  /** One plain line per platform with enough history, best first (T-54). */
  readonly sendableLines: readonly string[];
  /** The track-filter check line, or null when no sweep was measured this week (T-63). */
  readonly offTrackLine: string | null;
  /** True while the Apify token is rejected (T-114). */
  readonly apifyOff: boolean;
}

const reasonOf = (result: string, detail: string): string => {
  const d = detail.replace(/\s+/g, " ").trim();
  const text = d ? `${result}: ${d}` : result;
  return text.length > MAX_REASON_CHARS ? `${text.slice(0, MAX_REASON_CHARS - 1)}…` : text;
};

/** Resolved aggregator rows: all reached the employer's form URL; `filled` is those the pass filled (auto or needs_you). */
export function countAggregatorForms(lanes: readonly (string | null)[] = [], dropped = 0): Scoreboard["aggregator"] {
  return { reachedForm: lanes.length, filled: lanes.filter((l) => l === "auto" || l === "needs_you").length, dropped };
}

function countTailorFailures(reasons: readonly string[] = []): Scoreboard["tailorFailed"] {
  const by = new Map<string, number>();
  for (const r of reasons) {
    const key = r.replace(/\s+/g, " ").trim().slice(0, MAX_REASON_CHARS) || "unknown";
    by.set(key, (by.get(key) ?? 0) + 1);
  }
  return [...by].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

function notAutoSentReasonOf(reason: string): string | null {
  const notSentIdx = reason.lastIndexOf(NOT_AUTO_SENT_MARKER);
  const failedIdx = reason.lastIndexOf(AUTO_SEND_FAILED_MARK);
  if (notSentIdx < 0 && failedIdx < 0) return null;
  if (failedIdx > notSentIdx) {
    const clean = reason.slice(failedIdx + AUTO_SEND_FAILED_MARK.length).replace(/\s+/g, " ").trim();
    const text = clean ? `${AUTO_SEND_FAILED_MARK} ${clean}` : `${AUTO_SEND_FAILED_MARK} unknown`;
    return text.length > MAX_REASON_CHARS ? `${text.slice(0, MAX_REASON_CHARS - 1)}…` : text;
  }
  const clean = reason.slice(notSentIdx + NOT_AUTO_SENT_MARKER.length).replace(/\s+/g, " ").trim();
  return (clean.length > MAX_REASON_CHARS ? `${clean.slice(0, MAX_REASON_CHARS - 1)}…` : clean) || "unknown";
}

function countNotAutoSent(rows: readonly AutoLaneReasonRow[]): Scoreboard["notAutoSent"] {
  const by = new Map<string, number>();
  for (const r of rows) {
    if (r.apply_lane !== "auto" || !r.apply_lane_reason) continue;
    const key = notAutoSentReasonOf(r.apply_lane_reason);
    if (key === null) continue;
    by.set(key, (by.get(key) ?? 0) + 1);
  }
  return [...by].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason));
}

export function countScoreboard(i: ScoreboardInput): Scoreboard {
  const routed = i.caught.filter((r) => r.apply_lane_at && r.created_at && r.apply_lane_at.getTime() - r.created_at.getTime() <= ROUTE_WITHIN_MS);
  const autoCount = i.caught.filter((r) => r.apply_lane === "auto").length;
  const needsYouCount = i.caught.filter((r) => r.apply_lane === "needs_you").length;
  const via = (v: string) => i.submitted.filter((s) => s.via === v).length;
  const afterClick = via("telegram") + via("miniapp");
  const byHand = via("by-hand");
  const selfReported = via("self-reported");
  const sends = i.submitted.filter((x) => x.via !== "self-reported");
  const vps = i.attempts;
  const reasons = new Map<string, number>();
  for (const r of i.results) {
    if (r.result === "confirmed") continue;
    const key = reasonOf(r.result, r.detail);
    reasons.set(key, (reasons.get(key) ?? 0) + 1);
  }
  return {
    caught: i.caught.length,
    routedWithin2h: routed.length,
    filled: autoCount + needsYouCount,
    filledBy: { auto: autoCount, needsYou: needsYouCount },
    notAutoSent: countNotAutoSent(i.routedAutoToday ?? i.caught),
    sent: vps + afterClick + byHand,
    sentBy: { vps, afterClick, byHand },
    confirmed: sends.length,
    selfReported,
    codes: { auto: i.submitted.filter((x) => x.codeVia === "email-autoread").length, typed: i.submitted.filter((x) => x.codeVia === "typed").length },
    clicks: afterClick,
    failed: [...reasons].map(([reason, count]) => ({ reason, count })).sort((a, b) => b.count - a.count || a.reason.localeCompare(b.reason)),
    aggregator: countAggregatorForms(i.aggregatorLanes, i.aggregatorDropped),
    tailorFailed: countTailorFailures(i.tailorFailures),
    tailored: i.tailoredCount ?? 0,
    tailorCostUsd: i.tailorCostUsd ?? null,
    sendableLines: i.sendableRates ? sendableScoreboardLines(i.sendableRates) : [],
    offTrackLine: offTrackScoreboardLine(i.offTrackCheck ?? null),
    apifyOff: i.apifyOff === true,
    waiting: {
      needsYou: i.waitingLanes.filter((l) => l === "needs_you").length,
      handOff: i.waitingLanes.filter((l) => l === "hand_off").length,
    },
  };
}

/** True when nothing was sent, confirmed, self-reported, failed, or refused before auto-send. What waits for him is in the evening digest, so a 0-sent board adds nothing (T-32, T-110). */
export const isEmptyScoreboard = (s: Scoreboard): boolean => s.sent + s.confirmed + s.selfReported + s.failed.length + s.aggregator.reachedForm + s.aggregator.dropped + s.tailorFailed.length + s.tailored + s.notAutoSent.length === 0;

function lines(name: string, s: Scoreboard): string[] {
  const by = [`VPS ${s.sentBy.vps}`, `after your click ${s.sentBy.afterClick}`, ...(s.sentBy.byHand > 0 ? [`by hand ${s.sentBy.byHand}`] : [])].join(", ");
  const notConfirmed = Math.max(0, s.sent - s.confirmed);
  const out = [
    `<b>Scoreboard${name ? ` (${esc(name)})` : ""}: ${s.confirmed} confirmed, ${TARGET_LINE}</b>`,
    `Caught ${s.caught} → routed within 2h ${s.routedWithin2h} → filled ${s.filled} → tried ${s.sent} → confirmed ${s.confirmed}`,
    ...(notConfirmed > 0 ? [`Tried, not confirmed: ${notConfirmed}`] : []),
    ...(s.filled > 0 ? [`Filled: ${s.filledBy.auto} auto, ${s.filledBy.needsYou} needs you`] : []),
    `Tried by: ${by}`,
    `Your clicks: ${s.clicks}`,
    ...(s.notAutoSent.length > 0
      ? [`Not auto-sent: ${s.notAutoSent.reduce((n, f) => n + f.count, 0)}`, ...s.notAutoSent.map((f) => `• ${f.count} × ${esc(f.reason)}`)]
      : []),
    ...(s.selfReported > 0 ? [`You marked applied yourself: ${s.selfReported}`] : []),
    ...(s.codes.auto + s.codes.typed > 0 ? [`Codes: ${s.codes.auto} auto-read, ${s.codes.typed} typed by you`] : []),
    ...(s.aggregator.reachedForm > 0 ? [`Aggregator rows that reached an employer form: ${s.aggregator.reachedForm} (${s.aggregator.filled} filled)`] : []),
    ...(s.aggregator.dropped > 0 ? [`Aggregator rows left out (no employer link): ${s.aggregator.dropped}`] : []),
    ...(s.tailorFailed.length > 0 ? [`CV tailoring failed: ${s.tailorFailed.reduce((n, f) => n + f.count, 0)} (${s.tailorFailed.map((f) => `${f.count} × ${esc(f.reason)}`).join("; ")})`] : []),
    ...(s.tailored + s.tailorFailed.length > 0 || (s.tailorCostUsd ?? 0) > 0
      ? [`CV tailoring: ${s.tailored} tailored, ${s.tailorFailed.reduce((n, f) => n + f.count, 0)} failed, LLM cost $${(s.tailorCostUsd ?? 0).toFixed(2)}`]
      : []),
    ...(s.sendableLines.length > 0 ? [`Sendable by platform (last 30 days): ${s.sendableLines.map(esc).join("; ")}`] : []),
    ...(s.offTrackLine ? [esc(s.offTrackLine)] : []),
    ...(s.apifyOff ? [APIFY_OFF_SCOREBOARD_LINE] : []),
    `Waiting: needs you ${s.waiting.needsYou}, hand-off ${s.waiting.handOff}`,
  ];
  if (s.failed.length === 0) out.push("Failed: 0");
  else {
    out.push(`Failed: ${s.failed.reduce((n, f) => n + f.count, 0)}`);
    for (const f of s.failed) out.push(`• ${f.count} × ${esc(f.reason)}`);
  }
  return out;
}

/** The scoreboard as one or more messages: split on line boundaries, never by dropping a row. */
export function formatScoreboard(name: string, s: Scoreboard, maxChars: number = SCOREBOARD_MESSAGE_MAX_CHARS): string[] {
  const messages: string[] = [];
  let cur: string[] = [];
  let len = 0;
  for (const line of lines(name, s)) {
    if (cur.length > 0 && len + line.length + 1 > maxChars) {
      messages.push(cur.join("\n"));
      cur = [];
      len = 0;
    }
    cur.push(line);
    len += line.length + 1;
  }
  if (cur.length > 0) messages.push(cur.join("\n"));
  return messages;
}

/** [start, end) of the calendar day containing `now` in `timeZone`, as UTC instants (DST-safe for whole days). */
export function dayWindow(now: Date, timeZone: string): { start: Date; end: Date } {
  const ymd = new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
  const midnight = (day: string): Date => {
    const guess = Date.parse(`${day}T00:00:00Z`);
    const parts = new Intl.DateTimeFormat("en-US", { timeZone, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" }).formatToParts(new Date(guess));
    const g = (t: string): number => Number(parts.find((x) => x.type === t)?.value ?? 0);
    const asLocal = Date.UTC(g("year"), g("month") - 1, g("day"), g("hour"), g("minute"));
    return new Date(guess - (asLocal - guess));
  };
  const next = new Date(Date.parse(`${ymd}T00:00:00Z`) + 36 * 3_600_000).toISOString().slice(0, 10);
  return { start: midnight(ymd), end: midnight(next) };
}
