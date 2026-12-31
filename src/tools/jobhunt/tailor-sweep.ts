/**
 * Tailor sweep (T-53): a CV for every row that reached hand_off or needs_you
 * ==========================================================================
 * The shadow pass tailors rows it routes while it has budget; this sweep catches the rest within the hour, so
 * a CV is ready before he opens the row. A row is queued by its lane and leaves the queue when `ats_json` is
 * written (tailorForRow does that after the one attempt, success or failure), except chain-down failures
 * (`LLM invocation failed`), which stay retryable for 7 days so an outage drains once the chain recovers (T-128).
 * Last in the queue: open rows of the last 7 days whose CV was built by older code (CV_FORMAT), rebuilt once each.
 * Free model chain only: when it is exhausted the failure is recorded (T-42) and the sweep stops; there is no
 * paid fallback. Tailoring only makes a CV file; nothing is applied or sent.
 */

import { childLogger } from "../../infra/logger.js";
import { artifactDirForChat } from "./resume-pdf.js";
import { realTailorDeps, tailorForRow, tailorPerRunCap, type TailorBudget, type TailorRow } from "./ats-tailor.js";
import { listProfiles, type JobSearchProfile } from "./profile-config.js";
import { CHAIN_DOWN_TAILOR_PREFIX, type AtsRecord } from "./ats-record.js";

/** The note tailorForRow writes when every model in the free chain failed (tailor-cv.ts "LLM invocation failed"). */
const CHAIN_DOWN = CHAIN_DOWN_TAILOR_PREFIX;
/** Missing or unreadable base CV (T-7: the CV dir may be empty on prod): every further row would fail the same way. */
const NO_BASE_CV = "failed Failed to load base CV";
const log = childLogger({ module: "tailor-sweep" });

export interface TailorSweepDeps {
  readonly now: () => Date;
  readonly profiles: () => readonly JobSearchProfile[];
  readonly pending: (profileId: string, now: Date, limit: number) => Promise<readonly TailorRow[]>;
  readonly tailorRow: (row: TailorRow, profile: JobSearchProfile, budget: TailorBudget) => Promise<AtsRecord | null>;
  readonly clearStaleNotes?: () => Promise<number>;
}

export interface TailorSweepOutcome {
  readonly tried: number;
  readonly tailored: number;
  readonly failed: number;
  /** True when the free model chain failed: the run stopped and the rest stay queued for the next run. */
  readonly chainExhausted: boolean;
}

export function realTailorSweepDeps(): TailorSweepDeps {
  return {
    now: () => new Date(),
    profiles: listProfiles,
    pending: async (profileId, now, limit) => (await import("../../db/job-apply-lane-queries.js")).listUntailoredLaneRows(profileId, now, limit),
    clearStaleNotes: async () => (await import("../../db/job-apply-lane-queries.js")).clearStaleTailorNotes(),
    tailorRow: async (row, profile, budget) => {
      const { jobsChatId } = await import("../../infra/telegram-send.js");
      return tailorForRow(realTailorDeps(), row, profile, artifactDirForChat(jobsChatId()), budget, { retryChainDown: true, rebuildOld: true });
    },
  };
}

export async function runTailorSweep(deps: TailorSweepDeps = realTailorSweepDeps(), env: NodeJS.ProcessEnv = process.env): Promise<TailorSweepOutcome> {
  if (deps.clearStaleNotes) {
    try {
      const cleared = await deps.clearStaleNotes();
      if (cleared > 0) log.info({ cleared }, "Tailor sweep: cleared stale chain-down tailor notes");
    } catch (err) {
      // allow-failopen: clearing stale tailor_note rows is bookkeeping and must not abort tailoring.
      log.warn({ err: (err as Error).message }, "Tailor sweep: failed to clear stale tailor notes");
    }
  }
  const cap = tailorPerRunCap(env);
  const budget: TailorBudget = { left: cap };
  let tried = 0;
  let tailored = 0;
  let failed = 0;
  let chainExhausted = false;
  for (const profile of deps.profiles()) {
    if (budget.left <= 0 || chainExhausted) break;
    const rows = await deps.pending(profile.id, deps.now(), budget.left);
    for (const row of rows) {
      if (budget.left <= 0 || chainExhausted || tried >= cap) break;
      tried += 1;
      try {
        const ats = await deps.tailorRow(row, profile, budget);
        if (ats?.tailored) tailored += 1;
        else {
          failed += 1;
          // No paid fallback: when the free chain is down, record this one and stop; the rest wait for the next run.
          if (ats?.tailor?.startsWith(CHAIN_DOWN) || ats?.tailor?.startsWith(NO_BASE_CV)) chainExhausted = true;
        }
      } catch (err) {
        // allow-failopen: one row's error must not stop the sweep; the row stays queued for the next run.
        failed += 1;
        log.warn({ rowId: row.id, err: (err as Error).message }, "Tailor sweep: row failed");
      }
    }
  }
  log.info({ tried, tailored, failed, cap, chainExhausted }, "Tailor sweep complete");
  return { tried, tailored, failed, chainExhausted };
}
