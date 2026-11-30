/**
 * Zero-pass streak policy: WHEN the funnel alert fires and what it says.
 *
 * Pure. Split out of sweep-heartbeat.ts, which is at the file-size limit.
 *
 * Weekends are quiet. Measured: weekday volume is 58-86 new roles a day, weekend
 * 12-38. On 2026-11-15 (Sunday) six sweeps in a row screened 0 with every board
 * fetched, no failures and ~80k postings seen, and the alert said the funnel
 * "may be restricted or closed". The next two sweeps passed 1 and 2.
 *
 * The weekend rule RAISES the threshold, it never suppresses. A suppressed alert
 * is a deleted alert (see afterQuietSweep: the guard fires once per streak), and
 * a real fault on a Saturday must still reach the founder.
 */

import type { FreeFunnel } from "./free-ingest.js";

/** Consecutive 0-pass sweeps (30 min each) before the alert on a weekday. */
export const ZERO_PASS_STREAK_THRESHOLD = 6;
/** Same, on Saturday/Sunday Amsterdam time: 18 sweeps = 9 h. */
export const WEEKEND_ZERO_PASS_STREAK_THRESHOLD = ZERO_PASS_STREAK_THRESHOLD * 3;

/**
 * A streak alerts only when no role reached screening, through ANY lane, for this long.
 * 2026-11-23..30: 20 alerts in 8 days, all "6 sweeps" (3 h), while the same lanes posted 16, 2 and 1 new roles
 * in the group digest. Three hours without a posting is an ordinary night; a day without one is not.
 */
export const NEW_ROLE_QUIET_WINDOW_MS = 24 * 60 * 60 * 1000;
/** The "Retired N dead boards" line rides on at most one ping a day (it repeated 73 times in 30 days). */
export const RETIRED_LINE_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** True when a role was stored inside the window. Unknown (null/undefined) is never read as "recent": the alert stays. */
export function newRoleRecently(lastNewRoleAt: Date | null | undefined, now: Date): boolean {
  return !!lastNewRoleAt && now.getTime() - lastNewRoleAt.getTime() < NEW_ROLE_QUIET_WINDOW_MS;
}

/** True when the retired-boards line has not gone out in the last day (epoch ms, or absent). */
export function retiredLineDue(lastAt: number | undefined, now: Date): boolean {
  return lastAt === undefined || now.getTime() - lastAt >= RETIRED_LINE_INTERVAL_MS;
}

/** Closing stages that mean a bug, not a quiet market. */
const STRUCTURAL_STAGES = new Set(["no body description", "undated publication"]);
/**
 * A structural stage is a fault only at volume. 2026-09-06: 7 bodyless Lever postings a sweep (a mapper bug).
 * 2026-11-15: 1 bodyless SmartRecruiters posting a sweep on a quiet Sunday (one bad listing, not a bug).
 */
export const STRUCTURAL_MIN_COUNT = 3;

type Stage = { readonly reason: string; readonly count: number } | null | undefined;

function isStructural(top: Stage): boolean {
  return !!top && STRUCTURAL_STAGES.has(top.reason) && top.count >= STRUCTURAL_MIN_COUNT;
}

export function isWeekendInAmsterdam(now: Date): boolean {
  const day = new Intl.DateTimeFormat("en-US", { timeZone: "Europe/Amsterdam", weekday: "short" }).format(now);
  return day === "Sat" || day === "Sun";
}

/** Boards fetched cleanly: known only when the sweep reported a failure count. */
export function boardsHealthy(funnel: FreeFunnel | null | undefined, top?: Stage): boolean {
  return funnel?.boardFailures === 0 && funnel.seen > 0 && !isStructural(top);
}

/** A real fault: failure count unknown (older snapshot), a board failed, nothing was seen, or a structural gate closed it at volume. */
export function sweepShowsFault(funnel: FreeFunnel | null | undefined, top: Stage): boolean {
  if (!funnel) return true; // unknown is never read as healthy
  if (funnel.boardFailures === undefined || funnel.boardFailures > 0 || funnel.seen === 0) return true;
  return isStructural(top);
}

export function zeroPassThreshold(now: Date, funnel: FreeFunnel | null | undefined, top?: Stage): number {
  return isWeekendInAmsterdam(now) && !sweepShowsFault(funnel, top)
    ? WEEKEND_ZERO_PASS_STREAK_THRESHOLD
    : ZERO_PASS_STREAK_THRESHOLD;
}

/** The alert line. Healthy boards read as a quiet period, never as "restricted or closed". */
export function formatZeroPassAlert(
  streak: number,
  funnel: FreeFunnel | null | undefined,
  top: { reason: string; count: number } | null,
  who: string,
  /** FUNNEL_ALERT_QUIET_DAY on: stage + Action wording. Off: the original text. */
  quietDay = false,
): string {
  if (boardsHealthy(funnel, top)) {
    const hours = streak / 2;
    return `ℹ️ <b>Quiet${who}</b>: 0 new roles passed in the last ${streak} sweeps (${hours}h). Boards are fine.`;
  }
  const dropClause = top ? ` (the last ${top.count} died at: ${top.reason})` : "";
  // A dedup-only streak does not support "restricted or closed", but is not proof
  // of health either: a frozen board cache looks the same. The alert still fires.
  const known = top?.reason === "already known in tracker";
  const diagnosis = quietDay
    ? known
      ? "No NEW postings reached screening in a day, on any lane. Either the market is flat or board fetches are serving stale data. Action: open /jobs; if it shows nothing new either, check the board fetch lane."
      : `The funnel may be restricted or closed (stage: ${top?.reason ?? "unknown"}). Action: check the board fetch logs for that stage.`
    : known
      ? "No NEW postings reached screening — either the market is flat or board fetches are serving stale data."
      : "The funnel may be restricted or closed.";
  return (
    `⚠ <b>Job lane funnel alert${who}</b> — 0 candidates passed for ${streak} consecutive sweeps` +
    `${dropClause}. ${diagnosis}`
  );
}
