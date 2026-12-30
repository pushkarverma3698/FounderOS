/**
 * Per-platform fetch health (T-48). The free-ats ledger row is one line for every board, so a platform
 * fetching 0 boards was invisible. One row per platform per sweep (feed "free-ats-platform:<ats>"),
 * on existing columns, no migration:
 *   requested = boards on file, returned = boards fetched OK, errored = boards that failed,
 *   screened  = postings returned by the fetched boards,
 *   seen/undated/stale/off_track/off_market = the cheap filters' drops on this platform's postings (T-93, platform-drops.ts),
 *   error     = "failed 404 x2, 429 x1; empty 5; dead skipped 12; deferred 3" (null when all three are zero).
 * Read it with:
 *   SELECT feed, requested, returned, errored, screened, error, created_at FROM agents.job_ingest_runs
 *   WHERE feed LIKE 'free-ats-platform:%' ORDER BY created_at DESC LIMIT 10;
 */
import { recordIngestRun } from "../../db/job-run-queries.js";
import { TENANT } from "../../core/config.js";
import { childLogger } from "../../infra/logger.js";
import type { PlatformDrops } from "./platform-drops.js";

const log = childLogger({ module: "jobhunt:platform-health" });

export const PLATFORM_FEED_PREFIX = "free-ats-platform:";
export const PLATFORM_FETCH_TARGET = 0.8;

export interface PlatformHealth {
  readonly ats: string;
  readonly onFile: number;
  readonly fetched: number;
  readonly failed: number;
  /** Fetched boards that answered with 0 postings: reachable, so counted as fetched (T-111). */
  readonly empty: number;
  /** Failed boards by HTTP status ("transport" when no status came back). */
  readonly failedByStatus: Readonly<Record<string, number>>;
  readonly deadSkipped: number;
  /** Boards a pause kept from being asked this sweep: neither fetched nor failed. */
  readonly deferred: number;
  readonly postings: number;
  /** Different boards that answered in the last 24 h, for a platform that rotates its boards (T-124). */
  readonly answered24h?: number;
}

interface Outcome {
  readonly board: { readonly ats: string };
  readonly ok: boolean;
  readonly status?: number;
  readonly error?: string;
  readonly candidates?: readonly unknown[];
}

/** Pure: boards on file, skipped boards, this sweep's outcomes and the deferred outcomes, grouped by platform. */
export function buildPlatformHealth(
  onFile: readonly { readonly ats: string }[],
  deadSkipped: readonly { readonly ats: string }[],
  results: readonly Outcome[],
  deferred: readonly { readonly board: { readonly ats: string } }[],
  answered24h: Readonly<Record<string, number | undefined>> = {},
): PlatformHealth[] {
  const by = new Map<string, { -readonly [K in keyof PlatformHealth]: PlatformHealth[K] }>();
  const get = (ats: string) => {
    let p = by.get(ats);
    if (!p) by.set(ats, (p = { ats, onFile: 0, fetched: 0, failed: 0, empty: 0, failedByStatus: {}, deadSkipped: 0, deferred: 0, postings: 0 }));
    return p;
  };
  for (const b of onFile) get(b.ats).onFile++;
  for (const b of deadSkipped) get(b.ats).deadSkipped++;
  for (const d of deferred) get(d.board.ats).deferred++;
  for (const r of results) {
    const p = get(r.board.ats);
    if (r.ok) {
      p.fetched++;
      p.postings += r.candidates?.length ?? 0;
      if (!r.candidates?.length) p.empty++;
    } else {
      p.failed++;
      const k = r.status === undefined ? "transport" : String(r.status);
      p.failedByStatus = { ...p.failedByStatus, [k]: (p.failedByStatus[k] ?? 0) + 1 };
    }
  }
  for (const p of by.values()) if (p.deferred > 0 && answered24h[p.ats] !== undefined) p.answered24h = answered24h[p.ats]!;
  return [...by.values()].sort((a, b) => a.ats.localeCompare(b.ats));
}

export function describePlatformError(p: PlatformHealth): string | null {
  const parts: string[] = [];
  const f = Object.entries(p.failedByStatus).map(([s, n]) => `${s} x${n}`);
  if (f.length) parts.push(`failed ${f.join(", ")}`);
  if (p.empty) parts.push(`empty ${p.empty}`);
  if (p.deadSkipped) parts.push(`dead skipped ${p.deadSkipped}`);
  if (p.deferred) parts.push(`deferred ${p.deferred}`);
  if (p.answered24h !== undefined) parts.push(`answered 24h ${p.answered24h}`);
  return parts.length ? parts.join("; ") : null;
}

/** One row per platform. Never throws into the sweep. */
export async function recordPlatformHealth(sweepId: string, health: readonly PlatformHealth[],
  drops?: ReadonlyMap<string, PlatformDrops>,
): Promise<void> {
  for (const p of health) {
    if (p.onFile === 0) continue;
    const d = drops?.get(p.ats);
    try {
      await recordIngestRun({
        tenant_id: TENANT,
        sweep_id: sweepId,
        feed: `${PLATFORM_FEED_PREFIX}${p.ats}`,
        pool: "free-boards",
        track: "all",
        requested: p.onFile,
        returned: p.fetched,
        errored: p.failed,
        screened: p.postings,
        error: describePlatformError(p),
        ...(d ? { seen: d.seen, undated: d.undated, stale: d.stale, off_track: d.offTrack, off_market: d.offMarket } : {}),
      });
    } catch (err) {
      // allow-failopen: a lost health row blinds one sweep for one platform; it must not cost the sweep.
      log.warn({ err: (err as Error).message, ats: p.ats }, "Platform health row could not be written");
    }
  }
}

export interface PlatformRow {
  readonly ats: string;
  readonly requested: number;
  readonly returned: number;
  readonly error: string | null;
}

/**
 * Scoreboard lines, plain words: one per platform whose latest sweep fetched under 80% of its live boards.
 * Workday is left out: it rotates a slice of its boards per sweep by design, so one sweep is never 80%;
 * its 24-hour coverage line (workday-coverage.ts) already reports it. A row that carries "answered 24h N"
 * (Workable, T-124) rotates too and is judged on that day's boards;
 * without the count (just restarted) a sweep is judged on the boards it asked.
 */
export function platformHealthLines(latest: readonly PlatformRow[]): string[] {
  const out: string[] = [];
  for (const r of latest) {
    if (r.ats === "workday") continue;
    const dead = /dead skipped (\d+)/.exec(r.error ?? "");
    const day = /answered 24h (\d+)/.exec(r.error ?? "");
    const deferred = day ? null : /deferred (\d+)/.exec(r.error ?? "");
    const live = r.requested - (dead ? Number(dead[1]) : 0) - (deferred ? Number(deferred[1]) : 0);
    if (live <= 0) continue;
    const got = day ? Number(day[1]) : r.returned;
    const ratio = got / live;
    if (ratio >= PLATFORM_FETCH_TARGET) continue;
    const failed = /failed ([^;]+)/.exec(r.error ?? "");
    const failedN = failed ? [...failed[1]!.matchAll(/x(\d+)/g)].reduce((n, m) => n + Number(m[1]), 0) : 0;
    const empty = /empty (\d+)/.exec(r.error ?? "");
    const notes = [
      ...(failed ? [`${failedN} failed (${failed[1]!.trim()})`] : []),
      ...(empty ? [`${empty[1]} of the fetched answered with 0 jobs`] : []),
    ];
    out.push(`${r.ats}: only ${got} of ${live} boards fetched ${day ? "in the last 24 hours" : "on the last sweep"} (${Math.round(ratio * 100)}%), below the 80% target.${notes.length ? ` ${notes.join("; ")}.` : ""}`);
  }
  return out;
}
