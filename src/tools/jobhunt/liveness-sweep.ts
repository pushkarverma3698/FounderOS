/**
 * T-61: scheduled liveness sweep. Before this, liveness was written only for the top N of a brief and for CSV
 * exports, so 66% of passing roles stayed `unknown`. The sweep checks every open pass row that was never checked
 * (or went stale) and records the verdict; `recordLiveness` moves an expired row out of the open stages.
 */
import { intEnv } from "../../core/config.js";
import { listLivenessDue } from "../../db/job-liveness-queries.js";
import { childLogger } from "../../infra/logger.js";
import { INDEED_SOURCE } from "./indeed-source.js";
import { LIVENESS_STALE_HOURS, refreshLiveness, type RefreshOutcome } from "./liveness-refresh.js";

const log = childLogger({ module: "jobhunt:liveness-sweep" });

export const LIVENESS_SWEEP_BUDGET = intEnv("LIVENESS_SWEEP_BUDGET", 700);
export const LIVENESS_SWEEP_CRON = "20 */4 * * *";

export async function runLivenessSweep(): Promise<RefreshOutcome> {
  // Indeed liveness is a paid Apify actor run; the sweep never spends money, so those rows keep the brief-time check.
  // Excluded in SQL, before the LIMIT: never-checked Indeed rows sort first and would otherwise fill the budget (T-68).
  const due = (
    await listLivenessDue({ staleHours: LIVENESS_STALE_HOURS, limit: LIVENESS_SWEEP_BUDGET, excludeSources: [INDEED_SOURCE] })
  ).filter((row) => row.source !== INDEED_SOURCE);
  if (due.length === 0) return { rows: [], verified: 0, skipped: 0, alreadyFresh: 0 };
  const out = await refreshLiveness(due, { budget: LIVENESS_SWEEP_BUDGET });
  log.info({ due: due.length, verified: out.verified, skipped: out.skipped }, "Liveness sweep complete");
  return out;
}
