/**
 * Workday coverage (T-40): boards actually fetched out of boards on file. The failure count hid the
 * lost coverage because a board a 429 paused is neither fetched nor failed. One ledger row per
 * sweep (feed "workday-coverage": requested = boards on file, returned = DISTINCT boards fetched in
 * the trailing 24 h, screened = boards fetched by this sweep) feeds a daily one-line report.
 * The trailing-24 h set lives in memory, so a restart empties it and the figure can only
 * UNDERstate coverage, never overstate it.
 */
import { recordIngestRun } from "../../db/job-run-queries.js";
import { TENANT } from "../../core/config.js";
import { childLogger } from "../../infra/logger.js";

const log = childLogger({ module: "jobhunt:workday-coverage" });

export const WORKDAY_COVERAGE_FEED = "workday-coverage";
export const WORKDAY_COVERAGE_TARGET = 0.8;

export interface WorkdayCoverage {
  readonly total: number;
  readonly fetched: number;
  /** Board tokens fetched OK this sweep (unique per board). */
  readonly fetchedKeys: readonly string[];
}

/** When this process loaded the module: the trailing-24 h set cannot reach back past it. */
export const WORKDAY_COVERAGE_STARTED_AT = Date.now();

const DAY_MS = 24 * 60 * 60_000;
const lastFetched = new Map<string, number>();

/** Test hook: forget the trailing-24 h set (a process restart does the same). */
export function resetWorkdayCoverage(): void {
  lastFetched.clear();
}

/** Board tokens of one platform fetched OK in a sweep. Failed and paused boards are not fetched. */
export function fetchedKeys(
  results: readonly { readonly ok: boolean; readonly board: { readonly ats: string; readonly token: string } }[],
  ats: string,
): string[] {
  return results.filter((r) => r.ok && r.board.ats === ats).map((r) => r.board.token);
}

/** One row per sweep. Never throws into the sweep. */
export async function recordWorkdayCoverage(sweepId: string, cov: WorkdayCoverage, now: Date = new Date()): Promise<void> {
  if (cov.total === 0) return;
  const t = now.getTime();
  for (const k of cov.fetchedKeys) lastFetched.set(k, t);
  for (const [k, ms] of lastFetched) if (t - ms > DAY_MS) lastFetched.delete(k);
  try {
    await recordIngestRun({
      tenant_id: TENANT,
      sweep_id: sweepId,
      feed: WORKDAY_COVERAGE_FEED,
      pool: "free-boards",
      track: "all",
      requested: cov.total,
      returned: Math.min(lastFetched.size, cov.total),
      screened: cov.fetched,
    });
  } catch (err) {
    // allow-failopen: a lost coverage row understates one sweep; it must not cost the sweep.
    log.warn({ err: (err as Error).message }, "Workday coverage row could not be written");
  }
}

export interface CoverageWindow {
  readonly sweeps: number;
  /** Distinct boards fetched in the trailing 24 h, from the window's latest row. */
  readonly fetched: number;
  readonly total: number;
  /** How long the process has been up at report time; under 24 h the fetched count is a floor. */
  readonly uptimeMs?: number;
}

export function workdayCoverageLine(w: CoverageWindow): string {
  if (w.sweeps === 0 || w.total === 0) return "Workday: no sweep recorded in the last 24 h.";
  const ratio = Math.min(1, w.fetched / w.total);
  const pct = Math.round(ratio * 100);
  const low = ratio < WORKDAY_COVERAGE_TARGET ? ", below the 80% target" : "";
  const floor = w.uptimeMs !== undefined && w.uptimeMs < DAY_MS ? "at least " : "";
  return `Workday: ${floor}${Math.min(w.fetched, w.total)} of ${w.total} boards fetched in the last 24 h (${pct}%) over ${w.sweeps} sweeps${low}.`;
}
