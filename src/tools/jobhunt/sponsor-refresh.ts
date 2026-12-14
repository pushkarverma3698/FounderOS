/**
 * Monthly IND register refresh (T-102). The register was scraped once, 2026-07-29, and nothing refreshed it:
 * every employer recognised since read `not-sponsor`. This job re-scrapes the free public page, refuses a
 * file with under 90% of the old entries (a layout change must not shrink the market), and swaps the
 * runtime copy atomically. The git file stays the fallback.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { childLogger } from "../../infra/logger.js";
import { fetchRegisterRows, toCsv, type Sponsor } from "./ind-register.js";
import { parseSponsorCsv, resetSponsorIndexCache, runtimeRegisterPath, SPONSOR_REGISTER_PATH, type RegisterStaleness } from "./sponsor-registry.js";

const log = childLogger({ module: "sponsor-refresh" });

/** A new file must hold at least this share of the old entry count. */
export const REFRESH_MIN_RATIO = 0.9;

export interface SwapResult {
  readonly swapped: boolean;
  readonly before: number;
  readonly after: number;
  readonly reason?: string;
}

/**
 * Write `rows` to `path` unless that shrinks the entry count below the guard. Atomic (tmp + rename).
 * With no runtime copy yet, the guard counts the file the gate reads today (the git fallback), so the
 * first refresh cannot swap in a short scrape either.
 */
export function swapRegister(
  path: string,
  rows: readonly Sponsor[],
  now: Date = new Date(),
  fallback: string = SPONSOR_REGISTER_PATH,
): SwapResult {
  const current = existsSync(path) ? path : fallback;
  const before = existsSync(current) ? parseSponsorCsv(readFileSync(current, "utf8")).length : 0;
  const after = rows.length;
  if (before > 0 && after < before * REFRESH_MIN_RATIO) {
    return { swapped: false, before, after, reason: `new file has ${after} entries, under ${Math.round(REFRESH_MIN_RATIO * 100)}% of the old ${before}` };
  }
  mkdirSync(dirname(path), { recursive: true });
  const tmp = `${path}.tmp`;
  writeFileSync(tmp, toCsv(rows, now), "utf8");
  renameSync(tmp, path);
  resetSponsorIndexCache();
  return { swapped: true, before, after };
}

export interface RefreshDeps {
  readonly path?: string;
  readonly fetchRows?: () => Promise<readonly Sponsor[]>;
  readonly now?: Date;
  readonly send?: (text: string) => Promise<unknown>;
}

/** One refresh run. Never throws: a failure leaves the old file and is reported. */
export async function runSponsorRefresh(deps: RefreshDeps = {}): Promise<SwapResult> {
  const path = deps.path ?? runtimeRegisterPath();
  const now = deps.now ?? new Date();
  let result: SwapResult;
  try {
    result = swapRegister(path, await (deps.fetchRows ?? (() => fetchRegisterRows()))(), now);
  } catch (err) {
    // allow-failopen: a failed scrape keeps the previous register, and the failure is sent to chat below.
    result = { swapped: false, before: 0, after: 0, reason: (err as Error).message };
  }
  const text = result.swapped
    ? `IND sponsor register refreshed: ${result.before} -> ${result.after} entries.`
    : `IND sponsor register NOT refreshed (${result.reason}); the old file stays.`;
  if (deps.send) {
    try {
      await deps.send(text);
    } catch (err) {
      // allow-failopen: the swap already happened; a chat failure must not undo or hide it, so it is logged only.
      log.warn({ err: (err as Error).message }, "sponsor refresh: chat send failed");
    }
  }
  return result;
}

/** One digest line while the register is too old to trust a miss; null while fresh. */
export function registerAgeLine(s: RegisterStaleness): string | null {
  if (!s.stale) return null;
  return s.ageDays === null
    ? "IND sponsor register: no scrape date; unknown employers read uncertain, not not-sponsor."
    : `IND sponsor register is ${s.ageDays} days old; unknown employers read uncertain, not not-sponsor.`;
}
