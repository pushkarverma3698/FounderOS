/**
 * job_applications: Location-only flagged aggregator rows for the re-screen (T-86).
 * Kept apart from job-apply-lane-queries.ts so the lane pool query there stays as it is.
 */

import { and, asc, eq, isNotNull, isNull, like, lt, ne, not, or, sql } from "drizzle-orm";
import { getDb } from "./client.js";
import { applyQueueFreshnessSql } from "./job-queries.js";
import { POSTING_WINDOW_MS } from "../tools/jobhunt/apply-lane.js";
import { jobApplications, type JobApplication } from "./schema.js";

const WINDOW_MS = 24 * 60 * 60 * 1000;
const LIMIT = 100;

/** Aggregator rows with a flagged gate and no lane yet. The caller keeps only those whose one non-pass gate is Location. */
export async function listFlaggedAggregatorRows(profileId: string, now: Date): Promise<JobApplication[]> {
  const cutoff = new Date(now.getTime() - WINDOW_MS);
  const postedCutoff = new Date(now.getTime() - POSTING_WINDOW_MS);
  const anchor = sql`coalesce(${jobApplications.posted_at}, ${jobApplications.created_at})`;
  return getDb()
    .select()
    .from(jobApplications)
    .where(
      and(
        eq(jobApplications.profile_id, profileId),
        applyQueueFreshnessSql(postedCutoff),
        isNull(jobApplications.apply_lane),
        isNotNull(jobApplications.gate_json),
        like(jobApplications.gate_json, '%"gate":"Location"%'),
        like(jobApplications.gate_json, '%"status":"flag"%'),
        not(like(jobApplications.gate_json, '%"status":"reject"%')),
        or(like(jobApplications.url, "%himalayas.app%"), like(jobApplications.url, "%arbeitnow%"), like(jobApplications.url, "%jobicy.com%"), like(jobApplications.url, "%adzuna.%")),
        isNull(jobApplications.applied_at),
        isNull(jobApplications.skipped_at),
        ne(jobApplications.liveness, "expired"),
        or(isNull(jobApplications.apply_lane_at), lt(jobApplications.apply_lane_at, cutoff)),
      ),
    )
    .orderBy(sql`${jobApplications.fit_score} desc nulls last`, asc(anchor))
    .limit(LIMIT);
}

/** Store the re-screened gates on the row. */
export async function recordRescreenedGates(id: string, gateJson: string): Promise<void> {
  await getDb().update(jobApplications).set({ gate_json: gateJson }).where(eq(jobApplications.id, id));
}
