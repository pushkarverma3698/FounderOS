/**
 * FounderOS — job_ingest_runs query functions
 * ===========================================
 * The cost ledger for the daily job sweep. One row per paid feed call.
 *
 * Kept out of job-queries.ts, which is already near the LOC budget and is about
 * application STATE — a different question from what the pipeline spends.
 *
 * A failed call gets a row too. The actor start is billed whether or not the run
 * returns anything, so a ledger that recorded only successes would under-report
 * exactly on the days something is wrong.
 */

import { and, desc, eq, gte, like, ne, notLike, sql } from "drizzle-orm";
import { getDb } from "./client.js";
import { jobIngestRuns, type JobIngestRun, type NewJobIngestRun } from "./schema.js";

const DEFAULT_TENANT = "turicks";

/**
 * A sweep's `error` that says only "skipped N dead boards" (Postgres regex). The sweep sat boards
 * out on purpose because they 404 every time (board-health.ts writes this exact text through
 * appendSkippedDead): nothing failed and no posting is missing, so it must not be counted as an
 * error. A run that ALSO had real failures reads "3 board(s) failed: … | skipped N dead boards"
 * and does not match. tests/unit/jobhunt/skip-only-error-contract.test.ts pins this against the writer.
 */
export const SKIP_ONLY_ERROR_PATTERN = "^skipped [0-9]+ dead boards$";

/** Record one query's cost and yield. Never throws into the sweep. */
export async function recordIngestRun(row: NewJobIngestRun): Promise<JobIngestRun | null> {
  const db = getDb();
  const [saved] = await db.insert(jobIngestRuns).values(row).returning();
  return saved ?? null;
}

interface SpendWindow {
  /** Paid feed calls in the window. */
  readonly runs: number;
  readonly returned: number;
  readonly screened: number;
  readonly passed: number;
  readonly costUsd: number;
  /**
   * Calls that failed. Still billed a start, so still part of the cost. A call that only
   * skipped dead boards (SKIP_ONLY_ERROR_PATTERN) did not fail and is not counted.
   */
  readonly failed: number;
  /** Postings never seen before. `returned` is the bill; this is what it bought. */
  readonly fresh: number;
}

/**
 * What the pipeline has spent since `since`, and what that bought.
 *
 * The brief prints this. A cost line the founder never sees is a cost line
 * nobody governs — and the whole reason this table exists is that "what does
 * this cost" was a question about our own system we could not answer from data.
 */
export async function summariseSpend(
  since: Date,
  opts: { tenantId?: string } = {},
): Promise<SpendWindow> {
  const db = getDb();
  const [row] = await db
    .select({
      runs: sql<number>`count(*)`,
      returned: sql<number>`coalesce(sum(${jobIngestRuns.returned}), 0)`,
      screened: sql<number>`coalesce(sum(${jobIngestRuns.screened}), 0)`,
      passed: sql<number>`coalesce(sum(${jobIngestRuns.passed}), 0)`,
      cost: sql<string>`coalesce(sum(${jobIngestRuns.estimated_cost_usd}), 0)`,
      failed: sql<number>`count(*) filter (where ${jobIngestRuns.error} is not null and ${jobIngestRuns.error} !~ ${SKIP_ONLY_ERROR_PATTERN})`,
      fresh: sql<number>`coalesce(sum(${jobIngestRuns.fresh}), 0)`,
    })
    .from(jobIngestRuns)
    .where(
      and(
        eq(jobIngestRuns.tenant_id, opts.tenantId ?? DEFAULT_TENANT),
        gte(jobIngestRuns.created_at, since),
        ne(jobIngestRuns.feed, "workday-coverage"), // a coverage row is a metric, not a feed call
        notLike(jobIngestRuns.feed, "free-ats-platform:%"), // so is a per-platform health row (T-48)
      ),
    );

  return {
    runs: Number(row?.runs ?? 0),
    returned: Number(row?.returned ?? 0),
    screened: Number(row?.screened ?? 0),
    passed: Number(row?.passed ?? 0),
    costUsd: Number(row?.cost ?? 0),
    failed: Number(row?.failed ?? 0),
    fresh: Number(row?.fresh ?? 0),
  };
}

/**
 * Workday coverage since `since`: the LATEST row's distinct boards fetched (trailing 24 h) over boards
 * on file, plus the number of sweeps in the window. Rows are per sweep, so summing them would count
 * the same board many times.
 */
export async function summariseWorkdayCoverage(
  since: Date,
  opts: { tenantId?: string } = {},
): Promise<{ sweeps: number; fetched: number; total: number }> {
  const where = and(
    eq(jobIngestRuns.tenant_id, opts.tenantId ?? DEFAULT_TENANT),
    eq(jobIngestRuns.feed, "workday-coverage"),
    gte(jobIngestRuns.created_at, since),
  );
  const db = getDb();
  const [latest] = await db
    .select({ returned: jobIngestRuns.returned, requested: jobIngestRuns.requested })
    .from(jobIngestRuns)
    .where(where)
    .orderBy(desc(jobIngestRuns.created_at))
    .limit(1);
  const [cnt] = await db.select({ sweeps: sql<number>`count(*)` }).from(jobIngestRuns).where(where);
  const total = Number(latest?.requested ?? 0);
  return { sweeps: Number(cnt?.sweeps ?? 0), fetched: Math.min(Number(latest?.returned ?? 0), total), total };
}

/** The latest per-platform health row of each platform since `since` (T-48). */
export async function latestPlatformHealth(
  since: Date,
  opts: { tenantId?: string } = {},
): Promise<{ ats: string; requested: number; returned: number; error: string | null }[]> {
  const db = getDb();
  const rows = await db
    .select({ feed: jobIngestRuns.feed, requested: jobIngestRuns.requested, returned: jobIngestRuns.returned, error: jobIngestRuns.error })
    .from(jobIngestRuns)
    .where(
      and(
        eq(jobIngestRuns.tenant_id, opts.tenantId ?? DEFAULT_TENANT),
        like(jobIngestRuns.feed, "free-ats-platform:%"),
        gte(jobIngestRuns.created_at, since),
      ),
    )
    .orderBy(desc(jobIngestRuns.created_at));
  const seen = new Map<string, { ats: string; requested: number; returned: number; error: string | null }>();
  for (const r of rows) {
    const ats = r.feed.slice("free-ats-platform:".length);
    if (!seen.has(ats)) seen.set(ats, { ats, requested: r.requested, returned: r.returned, error: r.error });
  }
  return [...seen.values()];
}
