/**
 * Workday coverage (T-40): boards actually fetched out of boards on file. The failure count hid the
 * lost coverage because a board a 429 paused is neither fetched nor failed. One ledger row per
 * sweep (feed "workday-coverage": requested = boards on file, returned = boards fetched) feeds a
 * daily one-line report.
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
}

/** A sweep's boards of one platform fetched OK. Failed and paused boards are not fetched. */
export function countFetched(results: readonly { readonly ok: boolean; readonly board: { readonly ats: string } }[], ats: string): number {
  return results.filter((r) => r.ok && r.board.ats === ats).length;
}

/** One row per sweep. Never throws into the sweep. */
export async function recordWorkdayCoverage(sweepId: string, cov: WorkdayCoverage): Promise<void> {
  if (cov.total === 0) return;
  try {
    await recordIngestRun({
      tenant_id: TENANT,
      sweep_id: sweepId,
      feed: WORKDAY_COVERAGE_FEED,
      pool: "free-boards",
      track: "all",
      requested: cov.total,
      returned: cov.fetched,
    });
  } catch (err) {
    // allow-failopen: a lost coverage row understates one sweep; it must not cost the sweep.
    log.warn({ err: (err as Error).message }, "Workday coverage row could not be written");
  }
}

export interface CoverageWindow {
  readonly sweeps: number;
  /** Board fetches summed over the window's sweeps. */
  readonly fetched: number;
  readonly total: number;
}

export function workdayCoverageLine(w: CoverageWindow): string {
  if (w.sweeps === 0 || w.total === 0) return "Workday: no sweep recorded in the last 24 h.";
  const ratio = Math.min(1, w.fetched / w.total);
  const pct = Math.round(ratio * 100);
  const low = ratio < WORKDAY_COVERAGE_TARGET ? ", below the 80% target" : "";
  return `Workday: ${Math.min(w.fetched, w.total)} of ${w.total} boards fetched in the last 24 h (${pct}%) over ${w.sweeps} sweeps${low}.`;
}
