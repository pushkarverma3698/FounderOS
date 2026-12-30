/**
 * FounderOS — polling the free boards
 * ===================================
 * The network half of the free lane. Normalisation lives in free-ats-mappers.ts,
 * so everything here is about asking 238 third-party hosts a question without
 * letting any one of them break the sweep.
 *
 * WHY THIS LANE EXISTS. The metered feed is billed per job returned, which forces
 * it to ask narrow questions on a three-day cadence — and its median lag from a
 * posting going live to us seeing it was 19.6 hours (n=22, measured 2026-08-06).
 * These endpoints are unauthenticated and free, so this lane can ask for the
 * whole board every half hour and close that gap to minutes. That head start is
 * the entire product: the founder applies before the posting reaches the
 * aggregators everyone else is refreshing.
 *
 * THREE FAILURE RULES, all of them about not lying at the far end:
 *
 *   1. A board that fails is COUNTED, never skipped silently. A rotated token
 *      404s forever, and a registry quietly polling 230 of 238 boards produces
 *      the same "no new roles" as a quiet market.
 *   2. One board's failure never aborts the sweep. Losing 237 boards because one
 *      host is down is the pipeline failing at the moment it is unattended.
 *   3. A request that hangs is bounded. No timeout means one slow host stalls a
 *      sweep that is supposed to finish inside its 30-minute window.
 *
 * A FOURTH, ADDED 2026-08-21: retry on rate limits (e.g., Recruitee 429s).
 */

import { childLogger } from "../../infra/logger.js";
import { mapWithConcurrencyLimit } from "../../core/concurrency.js";
import { describeSkips, getLastRegistrySkips, type FreeAts, type FreeBoard } from "./free-boards.js";
import { createEtagCache, type EtagCache } from "./free-ats-cache.js";
import { HttpStatusError, NotJsonError, fetchPayload, wireFormatFor } from "./free-ats-transport.js";
import { fetchedKeys, workdayFetchedToday } from "./workday-coverage.js";
import { noteWorkableAnswers, pickWorkableBoards } from "./workable-rotation.js";
import { fetchBoardPages, uniquePostings } from "./board-pages.js";
import { pendingBodies } from "./pending-bodies.js";
import { paced, attemptsFor, workdayGate, PacingBudgetError, WorkdayPausedError, WORKDAY_PAUSED_MSG, selectWorkdayBoards, finishWorkdaySweep, requeueWorkdayBoards, workdayTenant } from "./workday-pacing.js";
import { GreenhouseDeferredError, greenhouseGate } from "./greenhouse-pause.js";
import { carriedFirst, recordRateLimited } from "./rate-limit-carry.js";
import { buildPlatformHealth, type PlatformHealth } from "./platform-health.js";
import { DEAD_BOARD_STREAK, planBoardPolls, recordBoardOutcomes, type BoardHealthDeps } from "./board-health.js";
import { describeFailedBoards, retiredBoards, type BoardReason } from "./board-failure.js";
import { getAdapter } from "./adapters/index.js";
import { decodeJobBody, employerOf, type BoardRequest, type NormalizedJob as FreeCandidate } from "./adapters/types.js";

// Re-exported so this module's public surface — and every test and caller that
// already imports from it — keeps resolving after the 2026-08-21 split.
export function boardUrl(board: FreeBoard): string {
  const adapter = getAdapter(board.ats);
  if (!adapter) throw new Error(`Unknown adapter: ${board.ats}`);
  return adapter.getBoardUrl(board);
}

export function jobBodyUrl(board: FreeBoard, externalId: string): string | null {
  const adapter = getAdapter(board.ats);
  if (!adapter) throw new Error(`Unknown adapter: ${board.ats}`);
  return adapter.getJobUrl(board, externalId);
}

export function extractBody(ats: FreeAts, payload: Record<string, unknown>): string {
  const adapter = getAdapter(ats);
  if (!adapter) throw new Error(`Unknown adapter: ${ats}`);
  return adapter.extractBody(payload);
}

// Ensure type is exported for backwards compatibility with tests and callers
export type { FreeCandidate };

const log = childLogger({ module: "jobhunt:free-ats" });

/** One board's list endpoint. Whole-board payloads, so more generous than a HEAD. */
export const BOARD_TIMEOUT_MS = 20_000;

/**
 * How many boards to poll at once.
 *
 * Bounded because the registry is not 238 independent hosts — it is three. All
 * 142 Greenhouse boards resolve to `boards-api.greenhouse.io`, so an unbounded
 * sweep would be a 142-request burst at a single origin every thirty minutes,
 * which is indistinguishable from a scraper. Eight keeps a full sweep inside a
 * couple of minutes while staying an unremarkable amount of traffic for a public
 * JSON API to serve.
 */
export const BOARD_CONCURRENCY = 8;

/**
 * Per-platform in-flight limits, because the platforms do not tolerate the same
 * rate.
 *
 * MEASURED 2026-08-20, on the first full sweep after the sponsor-board import took
 * the registry from 285 to 623: 40 boards failed, and 34 of those were Recruitee
 * answering HTTP 429. Recruitee serves each customer from its own subdomain but
 * rate-limits the caller, so eight in flight is a burst it refuses — the same 26
 * boards came back healthy at two during the import's retry pass.
 *
 * Groups run in parallel, so the ceiling is the sum (26) rather than 8. That is
 * MORE total traffic and LESS per origin: before this, all eight in-flight slots
 * could land on boards-api.greenhouse.io at once. Each platform is now bounded on
 * its own terms.
 */
export const PLATFORM_CONCURRENCY: Readonly<Record<FreeAts, number>> = {
  greenhouse: BOARD_CONCURRENCY,
  lever: BOARD_CONCURRENCY,
  ashby: BOARD_CONCURRENCY,
  recruitee: 2,
  smartrecruiters: BOARD_CONCURRENCY,
  workable: 2, // T-124: pacing alone cannot fix its 429s; workable-rotation.ts picks what the budget covers
  personio: 3,
  // hosts that all sit behind a handful of Workday datacenters. Four keeps the
  // per-origin burst in the same range as every other platform's single GET.
  workday: 4,
  teamtailor: BOARD_CONCURRENCY,
  // Below the default for the opposite reason to Personio's: BambooHR is the one
  // platform that must fetch a DETAIL payload before it can even judge freshness
  // (dateOnlyInDetail), so its true request count per sweep is the highest of the
  // three added on 2026-08-24 despite having the fewest boards.
  bamboohr: 4,
};

/**
 * Strict requests-per-second pacing. Even with a concurrency limit, 8 parallel workers
 * firing at t=0 yields a burst of 8 RPS, which triggers edge CDNs like Cloudflare.
 * These staggers enforce a minimum delay between each dispatch across a platform.
 * 100ms = Max 10 RPS. 300ms = Max ~3.3 RPS.
 */
export const PLATFORM_STAGGER_MS: Readonly<Record<FreeAts, number>> = {
  greenhouse: 100, lever: 100, ashby: 100, recruitee: 300, smartrecruiters: 100, 
  workable: 700, personio: 200, workday: 200, teamtailor: 100, bamboohr: 200,
};

/**
 * How many times one board is asked before it counts as failed.
 *
 * Three, not more. The sweep polls 623 boards inside a 30-minute window, and the
 * failure this bounds is a rate limit that clears in a second or two — a fourth
 * attempt buys almost nothing and costs every board in the queue behind it.
 */
export const BOARD_ATTEMPTS = 3;

/** Base unit of the backoff. Recruitee's window clears well inside a second. */
const RETRY_BASE_MS = 400;

/**
 * Statuses worth asking again.
 *
 * 429 is the one that matters and the reason this exists. The 5xx family is
 * included because a host that is briefly down is not a dead board, and the
 * alternative reading — treating it as one — is how a healthy company silently
 * leaves the registry. EVERYTHING ELSE IS NOT RETRIED, and 404 is the case that
 * proves the rule: a rotated token 404s forever, so retrying it is pure delay
 * charged to every board still queued behind it.
 */
const RETRYABLE_STATUSES: ReadonlySet<number> = new Set([429, 500, 502, 503, 504]);

/**
 * How long to wait before attempt `attempt + 1`, in ms.
 *
 * Exponential with FULL JITTER, and the jitter is not cosmetic: `PLATFORM_
 * CONCURRENCY.recruitee` sends boards at the limiter in a steady stream, so a
 * fixed backoff would retry them in lockstep and reproduce the same burst that
 * earned the 429. `random` is a parameter rather than a call to Math.random so
 * the growth and the ceiling are assertable without a flaky test.
 */
export function retryDelayMs(attempt: number, random: number): number {
  const ceiling = RETRY_BASE_MS * 2 ** (attempt - 1);
  return Math.round(ceiling * (0.5 + 0.5 * random));
}

/** Injectable wait for the retry tests. `cache: null` skips the Postgres validator cache: a one-off probe has no next sweep. */
export interface FetchBoardDeps {
  readonly sleep: (ms: number) => Promise<void>;
  readonly cache?: null;
}

export const realSleep: FetchBoardDeps = {
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

/**
 * Shared across the whole process, because a cache scoped to one sweep would be
 * empty on every sweep and revalidate nothing.
 */
const boardCache: EtagCache = createEtagCache();

export type BoardFetch =
  | { readonly ok: true; readonly board: FreeBoard; readonly candidates: readonly FreeCandidate[]; readonly employer?: string }
  | {
      readonly ok: false;
      readonly board: FreeBoard;
      readonly error: string;
      readonly status?: number;
      /** Set when a 200 came back that was not JSON (board-failure.ts counts it as permanent). */
      readonly kind?: "not-json";
      /** Set when Workable asked for a longer pause than a sweep can give (T-124). */
      readonly wait?: true;
    };

/**
 * Whether asking this host again could plausibly produce a different answer.
 *
 * A non-HTTP throw is a transport failure or our own abort — a socket reset or a
 * host that took longer than BOARD_TIMEOUT_MS — and those are transient by
 * nature, so they retry. Only a definite HTTP answer outside RETRYABLE_STATUSES
 * is taken as final.
 */
function isRetryable(err: unknown): boolean {
  if (err instanceof PacingBudgetError || err instanceof WorkdayPausedError || err instanceof GreenhouseDeferredError) return false;
  if (err instanceof NotJsonError) return false; // the same page comes back; three asks is three times the traffic
  return err instanceof HttpStatusError ? RETRYABLE_STATUSES.has(err.status) : true;
}

/**
 * Fetch and normalise one board, retrying the answers that mean "ask again".
 *
 * Returns a typed failure rather than throwing, because the caller's job is to
 * COUNT failures, not to be interrupted by them.
 *
 * THE MAPPER RUNS OUTSIDE THE RETRY. Normalisation is pure and deterministic, so
 * a mapper that throws will throw identically three times — retrying it would
 * turn one of our own bugs into three times the traffic at a third party.
 */
export async function fetchBoard(
  board: FreeBoard,
  deps: FetchBoardDeps = realSleep,
): Promise<BoardFetch> {
  const adapter = getAdapter(board.ats);
  if (!adapter) {
    return { ok: false, board, error: `Unknown adapter for platform: ${board.ats}` };
  }

  const format = adapter.getWireFormat();
  const ask = async (url: string, request?: BoardRequest): Promise<unknown> => {
    for (let attempt = 1; ; attempt++) {
      try {
        const get = () => paced(board.ats, () => fetchPayload(url, BOARD_TIMEOUT_MS, format, deps.cache === null ? null : boardCache, request), undefined, workdayTenant(board.token));
        return await (board.ats === "greenhouse" ? greenhouseGate.run(get) : get()); // T-157: pause on the first 429, sweep only
      } catch (err) {
        if (attempt >= attemptsFor(board.ats, BOARD_ATTEMPTS) || !isRetryable(err)) throw err;
        if (board.ats === "workday" && err instanceof HttpStatusError && err.status === 429) throw err; // #1387: no in-sweep retry
        let delay = retryDelayMs(attempt, Math.random());
        if (err instanceof HttpStatusError && err.retryAfterMs) {
          if (err.retryAfterMs > 60_000) throw err; // Don't hang the worker for more than a minute
          delay = Math.max(delay, err.retryAfterMs);
        }
        await deps.sleep(delay);
      }
    }
  };
  let payloads: unknown[];

  try {
    payloads = await fetchBoardPages(adapter, board, ask);
  } catch (err) {
    const status = err instanceof HttpStatusError || err instanceof GreenhouseDeferredError ? err.status : undefined;
    const long = err instanceof GreenhouseDeferredError || (board.ats === "workable" && err instanceof HttpStatusError && err.status === 429 && (err.retryAfterMs ?? 0) > 60_000);
    const kind = err instanceof NotJsonError ? ({ kind: "not-json" } as const) : long ? ({ wait: true } as const) : {};
    return { ok: false, board, error: (err as Error).message, ...(status === undefined ? {} : { status }), ...kind };
  }

  try {
    return { ok: true, board, candidates: uniquePostings(payloads.flatMap((p) => adapter.listJobs(p, board))), ...employerOf(adapter, payloads[0]) };
  } catch (err) {
    return { ok: false, board, error: (err as Error).message };
  }
}

export interface BoardSweep {
  readonly candidates: readonly FreeCandidate[];
  /** One entry per board that failed, named so a rotated token is findable. */
  readonly failures: readonly string[];
  /** Boards that sat out after ten straight permanent failures ("<ats>/<token>"), or absent when no record was kept. */
  readonly skippedDead?: readonly string[];
  /** Every retired board and why, including one being re-probed this sweep. Absent when no record was kept. */
  readonly retired?: readonly BoardReason[];
  /** Boards actually asked this sweep, not boards on file. */
  readonly boardsPolled: number;
  /** Workday boards on file vs fetched OK this sweep. Paused and failed boards are not fetched (T-40). */
  readonly workday?: { readonly total: number; readonly fetched: number; readonly fetchedKeys: readonly string[] };
  /** Boards fetched, failed, skipped and postings per platform this sweep (T-48). */
  readonly platformHealth?: readonly PlatformHealth[];
}

/**
 * Poll every board in the registry.
 *
 * Failures are collected and reported, never thrown. A sweep in which every
 * single board failed still returns normally with 238 failures — and that is the
 * point: the caller can then say "the lane is broken" instead of "the market is
 * quiet", which are the two readings this pipeline has historically confused.
 *
 * `health` is the persisted dead-board record (board-health.ts), OPT-IN: only the cron passes
 * it, so a script or a one-off run skips no dead board and touches nothing. Workable's budget binds every run (T-124). A skipped board is
 * counted in `skippedDead`, never dropped silently (rule 1 above).
 */
export async function sweepBoards(
  boards: readonly FreeBoard[],
  health?: BoardHealthDeps,
): Promise<BoardSweep> {
  workdayGate.reset(); greenhouseGate.reset();
  const plan = health ? await planBoardPolls(boards, health) : { poll: boards, skipped: [] };
  const workable = pickWorkableBoards(plan.poll); // T-124: its budget covers ~160 boards a sweep
  const poll = selectWorkdayBoards(workable.poll, Date.now(), health ? await workdayFetchedToday() : undefined);

  // Grouped by platform so each is bounded at its own rate (PLATFORM_CONCURRENCY).
  // Groups run concurrently, so a slow platform never serialises behind another.
  const byPlatform = new Map<FreeAts, FreeBoard[]>();
  for (const board of poll) {
    const group = byPlatform.get(board.ats);
    if (group) group.push(board);
    else byPlatform.set(board.ats, [board]);
  }

  let results = (
    await Promise.all(
      [...byPlatform].map(([ats, group]) =>
        mapWithConcurrencyLimit(
          carriedFirst(group),
          PLATFORM_CONCURRENCY[ats],
          fetchBoard,
          PLATFORM_STAGGER_MS[ats]
        )
      ),
    )
  )
    .flat();
  // Boards a 429 kept Workday from asking are deferred to a later sweep, not failures (#1387).
  greenhouseGate.end(); recordRateLimited(results); const wdKeys = fetchedKeys(results, "workday"); // T-124
  const workday = { total: plan.poll.filter((b) => b.ats === "workday").length, fetched: wdKeys.length, fetchedKeys: wdKeys };
  const isDeferred = (r: BoardFetch): boolean => !r.ok && (r.error === WORKDAY_PAUSED_MSG || r.wait === true); // T-124
  const deferredResults = results.filter(isDeferred);
  const deferred = deferredResults.length;
  if (deferred > 0) results = results.filter((r) => !isDeferred(r));
  finishWorkdaySweep([], wdKeys.map(workdayTenant)); // T-80: Workday 429s ~95% of VPS requests at any pace, so no tenant backoff
  requeueWorkdayBoards(deferredResults.filter((r) => r.board.ats === "workday").map((r) => r.board.token)); // boards the 429 kept from asking lead the next sweep
  const platformHealth = buildPlatformHealth(boards, plan.skipped, results, [...deferredResults, ...workable.deferred.map((board) => ({ board }))],
    { workable: noteWorkableAnswers(results, plan.poll) });

  const recorded = health ? await recordBoardOutcomes(results, health) : undefined;

  const candidates: FreeCandidate[] = [];
  const failures: string[] = [];

  for (const result of results) {
    if (result.ok) {
      candidates.push(...result.candidates);
    } else {
      failures.push(`${result.board.ats}/${result.board.token}: ${result.error}`);
    }
  }

  if (health) candidates.push(...pendingBodies(candidates)); // T-149: detail pages refused earlier

  // The registry's own drops, alongside the sweep's. A corpus import that wrote
  // a platform typo removes boards silently otherwise, and MIN_EXPECTED_BOARDS
  // is a floor, not a smoke alarm — it says nothing until a third of the file is
  // already gone.
  const skips = getLastRegistrySkips();
  if (skips.unknownPlatform + skips.blankToken + skips.duplicate > 0) {
    log.warn({ ...skips }, `Board registry rows dropped at parse — ${describeSkips(skips)}`);
  }

  // The registry boards past the threshold, from the record AFTER this sweep (or the one read, if it could not be written).
  const retired = "health" in plan ? retiredBoards(boards, recorded?.health ?? plan.health, DEAD_BOARD_STREAK) : undefined;

  // Each failure NAMED, because "5 failed" is not something anyone can fix: board id + reason, and the retired ids.
  log.info(
    {
      boards: poll.length - deferred,
      workdayDeferred: deferredResults.filter((r) => r.board.ats === "workday").length, greenhouseDeferred: deferredResults.filter((r) => r.board.ats === "greenhouse").length,
      workableDeferred: workable.deferred.length + deferredResults.filter((r) => r.board.ats === "workable").length,
      failed: failures.length,
      failedBoards: describeFailedBoards(results),
      skippedDead: plan.skipped.length,
      retired: retired?.length ?? 0,
      retiredBoards: (retired ?? []).map((r) => r.board),
      newlyRetired: recorded?.newlyRetired ?? [],
      candidates: candidates.length,
    },
    "Free board sweep complete",
  );

  return {
    candidates,
    failures,
    skippedDead: plan.skipped.map((b) => `${b.ats}/${b.token}`),
    ...(retired === undefined ? {} : { retired }),
    boardsPolled: poll.length - deferred,
    workday,
    platformHealth,
  };
}

// hydrateDescriptions moved to free-ats-hydrate.ts (400-line budget); re-exported so imports keep resolving.
export { hydrateDescriptions, DESCRIPTION_TIMEOUT_MS } from "./free-ats-hydrate.js";
export { summariseFailures } from "./free-ats-failure-summary.js";

// decodeJobBody lives in free-ats-mappers.ts; re-exported so imports keep resolving.
export { decodeJobBody };
