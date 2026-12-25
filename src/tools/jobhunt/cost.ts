/**
 * FounderOS — what the job feeds cost
 * ===================================
 * Apify bills these actors per EVENT, not per minute. Two events matter:
 * starting the actor, and each job it returns. Both prices are published on the
 * actor pages and both fall by ~2× to ~100× on a paid Apify plan, which is why
 * the plan tier is a parameter here rather than a constant baked into the sums.
 *
 * WHY THIS IS A MODULE AND NOT A COMMENT. Asked on 2026-08-01 what the pipeline
 * costs, the answer had to be rebuilt by hand from the pricing pages and a
 * reading of the cron schedule — a question about our own system that our own
 * system could not answer. Worse, the hand-built answer went stale the moment
 * the sweep's query count changed, and it changed twice that week. The numbers
 * live in code now, next to the code that spends them, and every run writes what
 * it cost to `job_ingest_runs`.
 *
 * ESTIMATED, and named so everywhere. Apify's own ledger is the invoice; this is
 * our arithmetic over the posted prices. It is right for noticing the day a
 * sweep doubled, and it is not an accounting record.
 */

/** Apify plan tiers, in the order they reduce the per-job price. */
export type ApifyPlan = "free" | "silver" | "gold";

export interface FeedPricing {
  /** Charged once per actor start, per GB of memory (minimum one event). */
  readonly perStartUsd: number;
  /** Charged per job returned in the dataset. */
  readonly perJobUsd: number;
}

/**
 * `fantastic-jobs~career-site-job-listing-api` — the ATS aggregator.
 *
 * The dominant cost of the sweep by a wide margin: at FREE tier one returned job
 * costs 240× what an Indeed job costs.
 */
export const ATS_PRICING: Readonly<Record<ApifyPlan, FeedPricing>> = {
  free: { perStartUsd: 0.01, perJobUsd: 0.012 },
  silver: { perStartUsd: 0.0001, perJobUsd: 0.006 },
  gold: { perStartUsd: 0.0001, perJobUsd: 0.004 },
};

/** The Indeed actor. Cheap enough that its cost is noise next to the ATS feed. */
export const INDEED_PRICING: Readonly<Record<ApifyPlan, FeedPricing>> = {
  free: { perStartUsd: 0.00001, perJobUsd: 0.00005 },
  silver: { perStartUsd: 0.00001, perJobUsd: 0.00005 },
  gold: { perStartUsd: 0.00001, perJobUsd: 0.00005 },
};

/**
 * Direct polling of Greenhouse, Lever and Ashby board endpoints — genuinely free.
 *
 * Zero on every plan because there is no actor, no key and no quota: these are
 * public JSON endpoints served by the ATS platforms themselves.
 *
 * PRICED AT ZERO RATHER THAN LEFT OUT. A lane with no pricing entry could not
 * write a ledger row, and a lane that writes no ledger row is indistinguishable
 * from one that never ran — which for something sweeping unattended every thirty
 * minutes is the failure mode that hides longest. A zero here is a measurement.
 */
export const FREE_PRICING: Readonly<Record<ApifyPlan, FeedPricing>> = {
  free: { perStartUsd: 0, perJobUsd: 0 },
  silver: { perStartUsd: 0, perJobUsd: 0 },
  gold: { perStartUsd: 0, perJobUsd: 0 },
};

/**
 * The plan we are actually on. Read from the environment so upgrading Apify is a
 * config change rather than a code change — and so the ledger stops lying about
 * the cost the same day the plan changes, not whenever someone remembers.
 */
export function currentPlan(env: NodeJS.ProcessEnv = process.env): ApifyPlan {
  const raw = (env["APIFY_PLAN"] ?? "free").toLowerCase();
  return raw === "silver" || raw === "gold" ? raw : "free";
}

/**
 * What one query cost: one start, plus one charge per job it returned.
 *
 * A FAILED query still costs a start. That is not a rounding detail — at FREE
 * tier a start is $0.01 and a returned job is $0.012, so a sweep where every
 * query fails still bills most of a successful sweep's floor. A cost model that
 * counted only successes would under-report precisely on the days something is
 * wrong.
 */
export function estimateQueryCost(
  pricing: Readonly<Record<ApifyPlan, FeedPricing>>,
  returned: number,
  plan: ApifyPlan = currentPlan(),
): number {
  const price = pricing[plan];
  return price.perStartUsd + Math.max(0, returned) * price.perJobUsd;
}

/** Round to the cent-fraction the ledger stores, so sums don't drift on floats. */
export function toLedgerAmount(usd: number): string {
  return usd.toFixed(6);
}

/**
 * An Apify error that means the request was refused at the door: the token was
 * rejected (401) or not allowed (403). No run was started, so nothing was billed.
 * Matches the text `runActorSync` produces: "... returned HTTP 401: {body}".
 */
export function isApifyAuthRefusal(error: string | null | undefined): boolean {
  return !!error && /returned HTTP (401|403)\b/.test(error);
}

/** True when Apify rejected the token itself (HTTP 401): later calls in the same sweep will also 401. */
export function isApifyTokenRejected(error: string | null | undefined): boolean {
  return !!error && /returned HTTP 401\b/.test(error);
}

/**
 * The failure lines for the founder's alert. Auth refusals collapse into ONE line
 * naming the cause (14 identical raw JSON bodies tell him nothing extra); every
 * other failure is kept as it was.
 */
export function summariseSweepFailures(failures: readonly string[]): string[] {
  const auth = failures.filter((f) => isApifyAuthRefusal(f));
  if (auth.length === 0) return [...failures];
  const n = (code: string) => auth.filter((f) => new RegExp(`returned HTTP ${code}\\b`).test(f)).length;
  const [n401, n403] = [n("401"), n("403")];
  let line: string;
  if (n403 === 0) {
    line = `Apify token rejected (401) on ${n401} call(s) — replace it. Nothing was billed.`;
  } else if (n401 === 0) {
    line = `Apify accepted the token but refused (403) on ${n403} call(s) — a plan or permission limit, not a bad token. Nothing was billed.`;
  } else {
    line = `Apify refused ${auth.length} call(s) (401 ×${n401}, 403 ×${n403}). Nothing was billed.`;
  }
  return [line, ...failures.filter((f) => !isApifyAuthRefusal(f))];
}
