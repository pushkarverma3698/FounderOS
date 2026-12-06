/** T-61: which open, salary-passing rows are due a liveness check. */
import { and, eq, inArray, isNull, lt, notInArray, or, sql } from "drizzle-orm";
import { getDb } from "./client.js";
import { jobApplications, type JobApplication } from "./schema.js";

/** Stages where the posting still matters to the founder. */
const OPEN_STAGES = ["screened", "drafted", "awaiting_approval"] as const;

/**
 * Pass rows never checked (or stuck on unknown/unverifiable) first, then any whose last check is older than
 * `staleHours`; freshest posting first. Expired rows are already out of `OPEN_STAGES`.
 */
export async function listLivenessDue(opts: {
  staleHours: number;
  limit: number;
  now?: Date;
  /** Sources the caller will not check; excluded before the LIMIT so they cannot fill it (T-68). */
  excludeSources?: readonly string[];
}): Promise<JobApplication[]> {
  const cutoff = new Date((opts.now ?? new Date()).getTime() - opts.staleHours * 3_600_000);
  return getDb()
    .select()
    .from(jobApplications)
    .where(
      and(
        eq(jobApplications.salary_status, "pass"),
        opts.excludeSources?.length ? notInArray(jobApplications.source, [...opts.excludeSources]) : undefined,
        inArray(jobApplications.stage, [...OPEN_STAGES]),
        or(
          inArray(jobApplications.liveness, ["unknown", "unverifiable"]),
          isNull(jobApplications.liveness_checked_at),
          lt(jobApplications.liveness_checked_at, cutoff),
        ),
      ),
    )
    .orderBy(sql`(${jobApplications.liveness} = 'unknown') desc`, sql`${jobApplications.posted_at} desc nulls last`)
    .limit(opts.limit);
}
