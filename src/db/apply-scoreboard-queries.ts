/**
 * The reads behind the daily apply scoreboard (src/tools/jobhunt/apply-scoreboard.ts): rows first seen in the
 * window, the open waiting lanes, and the auto-send and submit audit rows written in the window. Reads only.
 */

import { and, desc, eq, gte, inArray, lt, sql } from "drizzle-orm";
import { getDb } from "./client.js";
import { ATTEMPT_ACTION, RESULT_ACTION } from "./job-auto-send-queries.js";
import { AGGREGATOR_DROPPED_ACTION, AGGREGATOR_RESOLVED_ACTION, TAILOR_FAILED_ACTION, listWaitingLaneRows } from "./job-apply-lane-queries.js";
import { TAILOR_DONE_ACTION } from "./job-tailor-outcome.js";
import { actionLog, aiCallCosts, jobApplications } from "./schema.js";
import { OFF_TRACK_SAMPLE_ACTION, type OffTrackSummary } from "../tools/jobhunt/off-track-sample.js";
import { isApifyOff } from "../tools/jobhunt/apify-state.js";
import type { ScoreboardInput } from "../tools/jobhunt/apply-scoreboard.js";
import { childLogger } from "../infra/logger.js";
import { EMPTY_RATES, SENDABLE_WINDOW_DAYS, computeSendableRates, type SendableRates } from "../tools/jobhunt/sendable-rate.js";

const log = childLogger({ module: "db:sendable-rates" });

/** Measured sendable rate per platform from the last 30 days of apply lanes (T-54). Never throws: no history just means no tie-break. */
export async function loadSendableRates(now: Date): Promise<SendableRates> {
  try {
    const since = new Date(now.getTime() - SENDABLE_WINDOW_DAYS * 86_400_000).toISOString();
    const rows = await getDb()
      .select({ url: jobApplications.url, lane: jobApplications.apply_lane })
      .from(jobApplications)
      .where(and(inArray(jobApplications.apply_lane, ["auto", "needs_you", "hand_off"]), sql`${jobApplications.apply_lane_at} >= ${since}::timestamptz`));
    return computeSendableRates(rows);
  } catch (err) {
    // allow-failopen: the rate only breaks ties; a failed read must not cost the founder the brief.
    log.warn({ err: (err as Error).message }, "Sendable rates unavailable");
    return EMPTY_RATES;
  }
}

/** The newest track-filter check written by a sweep in the last 7 days for this profile (T-63). Never throws: no check just means no line. */
export async function loadOffTrackCheck(profileId: string, now: Date): Promise<OffTrackSummary | null> {
  try {
    const since = new Date(now.getTime() - 7 * 86_400_000);
    const [row] = await getDb()
      .select({ payload: actionLog.payload })
      .from(actionLog)
      .where(and(eq(actionLog.action, OFF_TRACK_SAMPLE_ACTION), sql`${actionLog.payload}->>'profileId' = ${profileId}`, gte(actionLog.created_at, since)))
      .orderBy(desc(actionLog.created_at))
      .limit(1);
    const p = row?.payload as Partial<OffTrackSummary> | null | undefined;
    if (!p || typeof p.offTrack !== "number" || typeof p.looksOnTrack !== "number") return null;
    return { offTrack: p.offTrack, looksOnTrack: p.looksOnTrack, examples: Array.isArray(p.examples) ? p.examples.filter((e): e is string => typeof e === "string") : [] };
  } catch (err) {
    // allow-failopen: the check is a side line; a failed read must not cost the founder the scoreboard.
    log.warn({ err: (err as Error).message }, "Off-track check unavailable");
    return null;
  }
}

/** Today's jobhunt worker spend from ai_call_costs (the tailor calls write there). Never throws: no read just means no cost shown. */
async function loadTailorCost(start: Date, end: Date): Promise<number | undefined> {
  try {
    const [r] = await getDb()
      .select({ usd: sql<string>`coalesce(sum(${aiCallCosts.cost_usd}), 0)` })
      .from(aiCallCosts)
      .where(and(eq(aiCallCosts.agent, "jobhunt"), eq(aiCallCosts.tier, "worker"), gte(aiCallCosts.created_at, start), lt(aiCallCosts.created_at, end)));
    return Number(r?.usd ?? 0);
  } catch (err) {
    // allow-failopen: the cost line is a side line; a failed read must not cost the founder the scoreboard.
    log.warn({ err: (err as Error).message }, "Tailor cost unavailable");
    return undefined;
  }
}

const SUBMITTED_ACTION = "job_application_submitted";

export async function loadScoreboardInput(profileId: string, start: Date, end: Date, now: Date): Promise<ScoreboardInput> {
  const db = getDb();
  const [caught, routedAutoToday] = await Promise.all([
    db
      .select({ created_at: jobApplications.created_at, apply_lane: jobApplications.apply_lane, apply_lane_at: jobApplications.apply_lane_at })
      .from(jobApplications)
      .where(and(eq(jobApplications.profile_id, profileId), gte(jobApplications.created_at, start), lt(jobApplications.created_at, end))),
    // Read by apply_lane_at so auto-send refusals/crashes on rows created on an earlier day are not missed (T-110).
    db
      .select({ apply_lane: jobApplications.apply_lane, apply_lane_reason: jobApplications.apply_lane_reason })
      .from(jobApplications)
      .where(
        and(
          eq(jobApplications.profile_id, profileId),
          eq(jobApplications.apply_lane, "auto"),
          gte(jobApplications.apply_lane_at, start),
          lt(jobApplications.apply_lane_at, end),
        ),
      ),
  ]);
  const logRows = (action: string) =>
    db
      .select({ payload: actionLog.payload })
      .from(actionLog)
      .where(and(eq(actionLog.action, action), sql`${actionLog.payload}->>'profileId' = ${profileId}`, gte(actionLog.created_at, start), lt(actionLog.created_at, end)));
  const [attempts, submitted, results, waiting, tailorFailed, dropped, tailorDone] = await Promise.all([
    logRows(ATTEMPT_ACTION),
    logRows(SUBMITTED_ACTION),
    logRows(RESULT_ACTION),
    listWaitingLaneRows(profileId, now),
    logRows(TAILOR_FAILED_ACTION),
    logRows(AGGREGATOR_DROPPED_ACTION),
    logRows(TAILOR_DONE_ACTION),
  ]);
  const tailorCostUsd = await loadTailorCost(start, end);
  const resolvedIds = (
    await db.select({ payload: actionLog.payload }).from(actionLog).where(and(eq(actionLog.action, AGGREGATOR_RESOLVED_ACTION), gte(actionLog.created_at, start), lt(actionLog.created_at, end)))
  ).map((r) => (r.payload as { rowId?: unknown } | null)?.rowId).filter((v): v is string => typeof v === "string");
  const aggregatorRows =
    resolvedIds.length === 0
      ? []
      : await db.select({ apply_lane: jobApplications.apply_lane }).from(jobApplications).where(and(eq(jobApplications.profile_id, profileId), inArray(jobApplications.id, resolvedIds)));
  const p = (r: { payload: unknown }) => (r.payload ?? {}) as { via?: string; codeVia?: string; result?: string; detail?: string; reason?: string };
  const sendableRates = await loadSendableRates(now);
  const offTrackCheck = await loadOffTrackCheck(profileId, now);
  return {
    sendableRates,
    offTrackCheck,
    apifyOff: isApifyOff(),
    caught,
    routedAutoToday,
    waitingLanes: waiting.map((w) => w.apply_lane),
    aggregatorLanes: aggregatorRows.map((r) => r.apply_lane),
    tailorFailures: tailorFailed.map((r) => p(r).reason ?? "unknown"),
    aggregatorDropped: dropped.length,
    tailoredCount: tailorDone.length,
    ...(tailorCostUsd === undefined ? {} : { tailorCostUsd }),
    attempts: attempts.length,
    submitted: submitted.map((r) => ({ via: p(r).via ?? null, codeVia: p(r).codeVia ?? null })),
    results: results.map((r) => ({ result: p(r).result ?? "unknown", detail: p(r).detail ?? "" })),
  };
}
