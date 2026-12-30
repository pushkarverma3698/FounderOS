/**
 * Jobs scheduler (2026-10-10): the crons of the standalone jobs process, and only those.
 *
 * Each entry is lifted unchanged from the retired src/infra/scheduler.ts: the free board
 * sweep (which also sends the due daily brief, alert-digest.ts), the follow-up nudges, the
 * Monday pipeline digest, the nightly funding grower, the weekly board import and
 * the daily findings check. Every job catches its own errors here, so a rejection never
 * becomes an unhandled one in the bot process.
 */

import cron from "node-cron";
import { appTimeZone } from "../core/time.js";
import { childLogger } from "../infra/logger.js";
import { runMaintenanceChild } from "../infra/child-run.js";
import { sendToChat } from "../infra/telegram-send.js";
import { FREE_SWEEP_CRON, JOB_SWEEP_CRON, JOB_SWEEP_TIME_ZONE, runFreeSweep, runJobIngestSweep } from "../tools/jobhunt/sweep-runner.js";
import { runPipelineDigest, runFollowupSweep } from "../tools/jobhunt/pipeline-followup.js";
import { realAutoSendHook } from "../gateway/auto-send-hook.js";
import { realShadowDeps, runShadowApply, shadowApplyEnabled } from "../tools/jobhunt/shadow-apply.js";
import { runEveningBatch, EVENING_CRON, EVENING_TIME_ZONE } from "./apply-evening-batch.js";
import { runMacOfflineAlertJob } from "./mac-offline-alert.js";
import { LIVENESS_SWEEP_CRON, runLivenessSweep } from "../tools/jobhunt/liveness-sweep.js";
import { runFundedDigestCron } from "./funded-command.js";
import { runFundedWeeklySummaryJob } from "./funded-digest.js";
import { runBoardExport } from "./funded-board.js";
import { READY_CRON, runReadyJobsCron } from "./ready-jobs.js";
import { runFreshJobsAfterSweep } from "./ready-jobs-fresh.js";
import { runJobhuntFindingsCheck } from "../evolution/jobhunt-check.js";

const log = childLogger({ module: "jobs-scheduler" });

/**
 * Daily 2am: sweep funding news and grow the free-lane board registry (zero LLM).
 * stderr is captured (child-run.ts): this sweep once crashed nightly and prod kept only `{"code":1}`.
 */
export async function runFundingGrowerSweep(): Promise<void> {
  await runMaintenanceChild("node", ["--import", "tsx/esm", "scripts/jobhunt-funding-grow.ts"], "Funding registry grower sweep");
}

async function runFollowups(): Promise<void> {
  const outcome = await runFollowupSweep();
  if (outcome.sent > 0 || outcome.failed > 0) log.info(outcome, "Follow-up nudge sweep complete");
}

/**
 * The free sweep, then (AUTO_APPLY_SHADOW=on) the shadow apply pass over what it caught. The pass has its own
 * guard: a failure there is logged and never turns the sweep tick into a rejection. Last, the best new jobs go to the
 * jobs group (T-155): only now do they have a lane and a tailored CV.
 */
export async function runFreeSweepAndShadowApply(): Promise<void> {
  await runFreeSweep();
  if (!shadowApplyEnabled()) return;
  try {
    await runShadowApply({ ...realShadowDeps(), autoSend: realAutoSendHook() });
  } catch (err) {
    log.error({ err: (err as Error).message }, "Shadow apply pass failed after the free sweep");
  }
  await runFreshJobsAfterSweep();
}

/** Hourly (T-53): tailor a CV for every hand_off / needs_you row the shadow pass did not reach. Never throws into the cron. */
export async function runTailorSweepJob(): Promise<unknown> {
  const { runTailorSweep } = await import("../tools/jobhunt/tailor-sweep.js");
  return runTailorSweep();
}

/** Daily one-line Workday coverage (T-40): boards fetched in the last 24 h against boards on file. */
export async function runWorkdayCoverageReport(now: Date = new Date()): Promise<string> {
  const { summariseWorkdayCoverage } = await import("../db/job-run-queries.js");
  const { workdayCoverageLine, workdayTrackingSince } = await import("../tools/jobhunt/workday-coverage.js");
  const window = await summariseWorkdayCoverage(new Date(now.getTime() - 24 * 3_600_000));
  const line = workdayCoverageLine({ ...window, trackedMs: now.getTime() - (await workdayTrackingSince(now.getTime())) });
  const { latestPlatformHealth } = await import("../db/job-run-queries.js");
  const { platformHealthLines } = await import("../tools/jobhunt/platform-health.js");
  const low = platformHealthLines(await latestPlatformHealth(new Date(now.getTime() - 24 * 3_600_000)));
  const { getSponsorRegister, registerStaleness } = await import("../tools/jobhunt/sponsor-registry.js");
  const { registerAgeLine } = await import("../tools/jobhunt/sponsor-refresh.js");
  const age = registerAgeLine(registerStaleness(getSponsorRegister().scrapedAt, now));
  const text = [line, ...low, ...(age ? [age] : [])].join("\n");
  log.info({ line, low }, "Workday coverage");
  await sendToChat(text);
  return text;
}

/** Weekly (T-49): re-probe the dead boards, revive the ones that answer, report the rest with replacements. */
export async function runDeadBoardReportJob(): Promise<unknown> {
  const { runDeadBoardReport } = await import("../tools/jobhunt/dead-board-report.js");
  const { boardHealthDeps } = await import("../tools/jobhunt/board-health.js");
  const { getFreeBoards } = await import("../tools/jobhunt/free-boards.js");
  const { fetchBoard } = await import("../tools/jobhunt/free-ats-source.js");
  return runDeadBoardReport({ registry: getFreeBoards, fetch: (b) => fetchBoard(b), health: boardHealthDeps(), send: (t) => sendToChat(t) });
}

/** Weekly (T-147): add sponsors and finance employers that now list Dutch vacancies on a board we can read. */
export async function runBoardImportJob(): Promise<unknown> {
  const { boardImportDeps, runBoardImport } = await import("../tools/jobhunt/board-import-run.js");
  return runBoardImport(boardImportDeps((t) => sendToChat(t)));
}

/** Monthly (T-102): re-scrape the IND register into the runtime copy. Never throws. */
export async function runSponsorRefreshJob(): Promise<unknown> {
  const { runSponsorRefresh } = await import("../tools/jobhunt/sponsor-refresh.js");
  return runSponsorRefresh({ send: (t) => sendToChat(t) });
}

export interface JobsCron {
  readonly name: string;
  readonly expr: string;
  readonly run: () => Promise<unknown>;
  /** Evaluated in the founder's timezone instead of the server's UTC. */
  readonly local?: boolean;
  /** An explicit zone for this entry (wins over `local`). */
  readonly timezone?: string;
}

export const JOBS_CRONS: readonly JobsCron[] = [
  { name: "free-sweep", expr: FREE_SWEEP_CRON, run: runFreeSweepAndShadowApply },
  { name: "tailor-sweep", expr: "20 * * * *", run: runTailorSweepJob },
  { name: "follow-up", expr: "0 9 * * *", run: runFollowups },
  { name: "pipeline-digest", expr: "0 9 * * 1", run: runPipelineDigest },
  { name: "funding-grower", expr: "0 2 * * *", run: runFundingGrowerSweep },
  // T-145: his 5 best open jobs with CV, letter and link, 08:50 in his timezone, to the jobs group. He submits them.
  { name: "ready-jobs", expr: READY_CRON, run: () => runReadyJobsCron(), local: true },
  // T-132: one Telegram digest of newly funded startups to the jobs group, 09:10 in his timezone, after the 02:00 grower.
  { name: "funded-startups-digest", expr: "10 9 * * *", run: () => runFundedDigestCron(), local: true },
  // T-135: Monday 09:20 in his timezone, to the jobs group: found, researched, sent, replied.
  { name: "funded-startups-weekly", expr: "20 9 * * 1", run: () => runFundedWeeklySummaryJob(), local: true },
  // T-147: Sunday, off the :00/:30 sweep minutes. It replaced a monthly message asking him to run the import by hand.
  { name: "board-import", expr: "45 4 * * 0", run: runBoardImportJob },
  // The one paid (Apify) sweep: 18:30 Amsterdam, so it lands before the 19:00 batch below. Spend-capped in spend-gate.ts.
  { name: "paid-sweep", expr: JOB_SWEEP_CRON, run: runJobIngestSweep, timezone: JOB_SWEEP_TIME_ZONE },
  // 09:30 in appTimeZone(): the server is on UTC, so a bare "30 9" would fire at 15:00 IST.
  // 19:00 Amsterdam, DST-safe because node-cron evaluates the expression in that zone. Off unless APPLY_EVENING_BATCH=on.
  { name: "apply-evening-batch", expr: EVENING_CRON, run: () => runEveningBatch(), timezone: EVENING_TIME_ZONE },
  { name: "workday-coverage", expr: "35 9 * * *", run: () => runWorkdayCoverageReport(), local: true },
  { name: "dead-board-report", expr: "15 10 * * 1", run: runDeadBoardReportJob, local: true },
  { name: "sponsor-register-refresh", expr: "0 3 2 * *", run: runSponsorRefreshJob, timezone: "Europe/Amsterdam" },
  { name: "liveness-sweep", expr: LIVENESS_SWEEP_CRON, run: runLivenessSweep },
  { name: "mac-offline-alert", expr: "*/30 * * * *", run: runMacOfflineAlertJob },
  // T-143: the UI's startups file. Every 10 minutes, so it exists soon after a deploy and shows marks made in the Mini App.
  { name: "funded-board", expr: "*/10 * * * *", run: () => runBoardExport() },
  { name: "findings", expr: "30 9 * * *", run: runJobhuntFindingsCheck, local: true },
];

export type ScheduleFn = (expr: string, fn: () => void, opts?: { timezone?: string }) => unknown;

export function startJobsScheduler(schedule: ScheduleFn = cron.schedule): void {
  const timezone = appTimeZone();
  for (const job of JOBS_CRONS) {
    const tick = () => {
      job.run().catch((err) => log.error({ cron: job.name, err: (err as Error).message }, "Jobs cron failed"));
    };
    const zone = job.timezone ?? (job.local ? timezone : undefined);
    if (zone) schedule(job.expr, tick, { timezone: zone });
    else schedule(job.expr, tick);
  }
  log.info({ crons: JOBS_CRONS.map((j) => `${j.name} ${j.expr}`), timezone }, "Jobs scheduler started");
}
