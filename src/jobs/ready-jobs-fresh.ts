/**
 * A strong new job, minutes after the sweep that caught it (T-155)
 * ================================================================
 * After each sweep: of the roles caught in the last 12 h and posted in the last 48 h, the best 2 that have a tailored
 * CV and are confirmed open right now go to the jobs group, each with its files, letter and one main button. At most
 * 8 a day, nothing from 22:00 to 09:00 his time, and silence when there is nothing: this must never become noise.
 * It shares the shown list and the lock with /ready, so no job comes twice. Nothing here submits anything.
 */

import { appTimeZone } from "../core/time.js";
import type { JobApplication } from "../db/schema.js";
import { childLogger } from "../infra/logger.js";
import { DEFAULT_PROFILE_ID } from "../tools/jobhunt/profile-config.js";
import { freshCard, readyFiles } from "./ready-jobs-format.js";
import { rankReadyJobs } from "./ready-jobs-pick.js";
import { preparePack, realReadyDeps, reasonOf, runExclusive, type ReadyDeps } from "./ready-jobs.js";

const log = childLogger({ module: "ready-jobs-fresh" });

export const FRESH_PER_SWEEP = 2;
export const FRESH_PER_DAY = 8;
const CAUGHT_WITHIN_MS = 12 * 3_600_000;
const POSTED_WITHIN_MS = 48 * 3_600_000;
const DAY_STARTS = 9;
const DAY_ENDS = 22;
/** Each check is one page read; the best few are enough to find 2 open ones. */
const CHECK_BUDGET = 6;

export interface FreshDeps extends Omit<ReadyDeps, "claimDay" | "releaseDay"> {
  readonly timeZone: string;
  /** The same rows with their live state read from the posting now. */
  readonly checkOpen: (rows: readonly JobApplication[]) => Promise<readonly JobApplication[]>;
}

const dayOf = (at: Date, timeZone: string): string => at.toLocaleDateString("en-CA", { timeZone });
const hourOf = (at: Date, timeZone: string): number => Number(at.toLocaleString("en-GB", { timeZone, hour: "2-digit", hourCycle: "h23" }));

const isFresh = (row: JobApplication, now: Date): boolean =>
  row.posted_at !== null && row.created_at !== null && now.getTime() - row.created_at.getTime() <= CAUGHT_WITHIN_MS && now.getTime() - row.posted_at.getTime() <= POSTED_WITHIN_MS;

/** Returns how many jobs were sent. One job's failure is logged and does not cost him the next. */
export async function runFreshJobs(d: FreshDeps): Promise<number> {
  const now = d.now();
  const hour = hourOf(now, d.timeZone);
  if (hour < DAY_STARTS || hour >= DAY_ENDS) return 0;
  let shown = d.readShown();
  const sentToday = Object.values(shown).filter((s) => s.via === "fresh" && dayOf(new Date(s.at), d.timeZone) === dayOf(now, d.timeZone)).length;
  const room = Math.min(FRESH_PER_SWEEP, FRESH_PER_DAY - sentToday);
  if (room <= 0) return 0;

  // Ranked first as if open, so only roles that would be sent cost a page read.
  const fresh = (await d.rows()).filter((row) => isFresh(row, now));
  const wanted = new Set(rankReadyJobs(fresh.map((row) => ({ ...row, liveness: "live", liveness_checked_at: now })), shown, now).slice(0, CHECK_BUDGET).map((r) => r.id));
  if (wanted.size === 0) return 0;
  const ranked = rankReadyJobs([...(await d.checkOpen(fresh.filter((row) => wanted.has(row.id))))], shown, now);

  let sent = 0;
  for (const row of ranked) {
    if (sent >= room) break;
    const before = shown;
    let filesSent = false;
    try {
      const pack = await preparePack(row, now, d);
      if (!pack) continue;
      // Recorded before the first message, so a restart or a failed card cannot repeat it every 30 minutes.
      shown = { ...shown, [row.id]: { at: d.now().toISOString(), company: row.company, via: "fresh" } };
      d.writeShown(shown);
      filesSent = await d.sendFiles(readyFiles(d.candidate, pack)).then(
        () => true,
        (err: unknown) => {
          log.error({ row: row.id, err: reasonOf(err) }, "Fresh job files not sent"); // allow-failopen: the card says the files did not arrive
          return false;
        },
      );
      const card = freshCard(pack, d.now(), filesSent);
      await d.send(card.text, card.keyboard);
      sent += 1;
      log.info({ row: row.id, company: row.company, lane: row.apply_lane, filesSent, caughtMinutes: Math.round((d.now().getTime() - (row.created_at ?? now).getTime()) / 60_000) }, "Fresh job sent");
    } catch (err) {
      log.error({ row: row.id, filesSent, err: reasonOf(err) }, "Fresh job failed"); // allow-failopen: the next role, or the next sweep, takes its place
      if (!filesSent && shown !== before) {
        // Nothing of it reached him: the next sweep may try again.
        shown = before;
        d.writeShown(shown);
      }
    }
  }
  return sent;
}

async function realFreshJob(): Promise<number> {
  const { listRecentQueueLaneRows } = await import("../db/job-apply-lane-queries.js");
  const { refreshLiveness } = await import("../tools/jobhunt/liveness-refresh.js");
  return runFreshJobs({
    ...(await realReadyDeps("jobs")),
    timeZone: appTimeZone(),
    rows: () => listRecentQueueLaneRows(DEFAULT_PROFILE_ID, new Date()),
    checkOpen: async (rows) => (await refreshLiveness(rows, { budget: CHECK_BUDGET, staleHours: 1 })).rows,
  });
}

/** The scheduler's step after each sweep. Never throws, and gives way when /ready is running: the next sweep catches up. */
export async function runFreshJobsAfterSweep(job: () => Promise<unknown> = realFreshJob): Promise<void> {
  try {
    await runExclusive(job, true);
  } catch (err) {
    log.error({ err: reasonOf(err) }, "Fresh jobs after the sweep failed"); // allow-failopen: the sweep's own work is done; the jobs wait for the next one
  }
}
