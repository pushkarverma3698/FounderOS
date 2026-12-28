/**
 * Workday coverage (T-40): boards actually fetched out of boards on file. The failure count hid the
 * lost coverage because a board a 429 paused is neither fetched nor failed. One ledger row per
 * sweep (feed "workday-coverage": requested = boards on file, returned = DISTINCT boards fetched in
 * the trailing 24 h, screened = boards fetched by this sweep) feeds a daily one-line report.
 * The trailing-24 h set is kept in memory and mirrored to a small JSON file under
 * FOUNDEROS_DATA_ROOT (same pattern as jobhunt-notify-state.ts), so a restart or deploy no longer
 * resets it. The file also remembers when tracking began: under 24 h of history the figure is a floor.
 * Decided 2026-12-15 (T-80): the target is an absolute 35 boards a day, not a share of boards on file.
 */
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { z } from "zod";
import { dataRoot } from "../../core/data-root.js";
import { recordIngestRun } from "../../db/job-run-queries.js";
import { TENANT } from "../../core/config.js";
import { childLogger } from "../../infra/logger.js";

const log = childLogger({ module: "jobhunt:workday-coverage" });

export const WORKDAY_COVERAGE_FEED = "workday-coverage";
/** Distinct Workday boards that must be fetched in 24 h (founder decision 2026-12-15). */
export const WORKDAY_COVERAGE_TARGET_BOARDS = 35;

export interface WorkdayCoverage {
  readonly total: number;
  readonly fetched: number;
  /** Board tokens fetched OK this sweep (unique per board). */
  readonly fetchedKeys: readonly string[];
}

const DAY_MS = 24 * 60 * 60_000;
const STATE_FILE_NAME = "workday-coverage-state.json";
const lastFetched = new Map<string, number>();
let trackingSince: number | null = null;
/** One shared load per process: concurrent first callers await the same read (T-113). */
let loading: Promise<void> | null = null;

const stateSchema = z.object({
  version: z.literal(1),
  since: z.number().finite(),
  fetched: z.record(z.number().finite()),
});

/** `FOUNDEROS_DATA_ROOT/workday-coverage-state.json`, resolved at call time so a test can move it. */
export function workdayCoverageStatePath(): string {
  return join(dataRoot(), STATE_FILE_NAME);
}

/** Test hook: forget everything in memory (a process restart does the same); the file is untouched. */
export function resetWorkdayCoverage(): void {
  lastFetched.clear();
  trackingSince = null;
  loading = null;
}

/** Load the file once per process. A missing or damaged file starts empty, with one warning. Never throws. */
function ensureLoaded(now: number): Promise<void> {
  loading ??= loadState(now);
  return loading;
}

async function loadState(now: number): Promise<void> {
  const path = workdayCoverageStatePath();
  try {
    const parsed = stateSchema.parse(JSON.parse(await readFile(path, "utf8")));
    trackingSince = parsed.since;
    for (const [k, ms] of Object.entries(parsed.fetched)) if (now - ms <= DAY_MS) lastFetched.set(k, ms);
  } catch (err) {
    // allow-failopen: a missing or damaged file starts empty; coverage is understated, never overstated.
    log.warn({ path, reason: (err as NodeJS.ErrnoException).code ?? (err as Error).message }, "Workday coverage state missing or unreadable, starting empty");
    lastFetched.clear();
    trackingSince = now;
  }
}

/** When coverage tracking began (oldest persisted state); the report treats under 24 h of history as a floor. */
export async function workdayTrackingSince(now: number = Date.now()): Promise<number> {
  await ensureLoaded(now);
  return trackingSince ?? now;
}

/** Boards read in the last 24 h, so a sweep spends its requests on the others (T-149). */
export async function workdayFetchedToday(now: number = Date.now()): Promise<ReadonlySet<string>> {
  await ensureLoaded(now);
  return new Set([...lastFetched].filter(([, ms]) => now - ms <= DAY_MS).map(([token]) => token));
}

async function saveState(now: number): Promise<void> {
  const path = workdayCoverageStatePath();
  const tmp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true });
    const state = { version: 1, since: trackingSince ?? now, fetched: Object.fromEntries(lastFetched) };
    await writeFile(tmp, JSON.stringify(state), "utf8");
    await rename(tmp, path);
  } catch (err) {
    // allow-failopen: losing one save only costs coverage history after a restart; it must not cost the sweep.
    await rm(tmp, { force: true }).catch(() => undefined);
    log.warn({ err: (err as Error).message }, "Workday coverage state could not be written");
  }
}

/** Board tokens of one platform fetched OK in a sweep. Failed and paused boards are not fetched. */
export function fetchedKeys(
  results: readonly { readonly ok: boolean; readonly board: { readonly ats: string; readonly token: string } }[],
  ats: string,
): string[] {
  return results.filter((r) => r.ok && r.board.ats === ats).map((r) => r.board.token);
}

/** One row per sweep. Never throws into the sweep. */
export async function recordWorkdayCoverage(sweepId: string, cov: WorkdayCoverage, now: Date = new Date()): Promise<void> {
  if (cov.total === 0) return;
  const t = now.getTime();
  await ensureLoaded(t);
  for (const k of cov.fetchedKeys) lastFetched.set(k, t);
  for (const [k, ms] of lastFetched) if (t - ms > DAY_MS) lastFetched.delete(k);
  await saveState(t);
  try {
    await recordIngestRun({
      tenant_id: TENANT,
      sweep_id: sweepId,
      feed: WORKDAY_COVERAGE_FEED,
      pool: "free-boards",
      track: "all",
      requested: cov.total,
      returned: Math.min(lastFetched.size, cov.total),
      screened: cov.fetched,
    });
  } catch (err) {
    // allow-failopen: a lost coverage row understates one sweep; it must not cost the sweep.
    log.warn({ err: (err as Error).message }, "Workday coverage row could not be written");
  }
}

export interface CoverageWindow {
  readonly sweeps: number;
  /** Distinct boards fetched in the trailing 24 h, from the window's latest row. */
  readonly fetched: number;
  readonly total: number;
  /** How long coverage has been tracked at report time; under 24 h the fetched count is a floor. */
  readonly trackedMs?: number;
}

export function workdayCoverageLine(w: CoverageWindow): string {
  if (w.sweeps === 0 || w.total === 0) return "Workday: no sweep recorded in the last 24 h.";
  const low = w.fetched < WORKDAY_COVERAGE_TARGET_BOARDS ? `, below the ${WORKDAY_COVERAGE_TARGET_BOARDS}-board target` : "";
  const floor = w.trackedMs !== undefined && w.trackedMs < DAY_MS ? "at least " : "";
  return `Workday: ${floor}${Math.min(w.fetched, w.total)} of ${w.total} boards fetched in the last 24 h over ${w.sweeps} sweeps${low}.`;
}
