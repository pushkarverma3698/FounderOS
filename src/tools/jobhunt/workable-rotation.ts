/**
 * Which Workable boards one sweep asks (T-124).
 *
 * MEASURED 2026-12-30 from the VPS: Workable limits the caller IP with a budget that refills at about
 * 6-7 requests a minute, whatever the pacing. The first 429 came after 70 requests following 13 idle
 * minutes, after 8 following 80 seconds and after 7 following 60 seconds, each with `Retry-After: 0`.
 * So a 30-minute slot buys ~170 answers for ~465 boards. Asking all of them made the same 83 boards
 * fail in every sweep, because the 429 carry kept file order instead of serving the longest wait first.
 *
 * So a sweep asks only what the budget covers: every Dutch board, then the boards that have waited
 * longest for an answer. The rest are deferred, not failed, and lead a later sweep.
 */
import type { FreeAts } from "./free-boards.js";

/** Under the ~170 answers a 30-minute slot buys, leaving room for the posting checks on the same host. */
export const WORKABLE_BOARDS_PER_SWEEP = 160;
/** Slots kept for boards outside the Netherlands, so they still rotate if the Dutch list grows. */
const OTHER_MARKET_SLOTS = 40;
/** A full turn takes 3.5 hours today and 4.5 with the Dutch list at its cap; before that the 24-hour count is too low. */
const FULL_TURN_MS = 6 * 60 * 60_000;
const SWEEP_SLOT_MS = 30 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/** When each board last answered. In memory: after a restart the start point moves with the clock instead. */
const answeredAt = new Map<string, number>();
/** When each board last used its turn: an answer or a real error (5xx, 404), never a 429. */
const turnAt = new Map<string, number>();
let trackingSince: number | undefined;

export function resetWorkableRotation(): void {
  answeredAt.clear();
  turnAt.clear();
  trackingSince = undefined;
}

export interface WorkablePick<T> {
  readonly poll: T[];
  /** Workable boards left for a later sweep. */
  readonly deferred: T[];
}

/** Other platforms pass through untouched. A 429 leaves a board's wait as it was, so it goes ahead next time. */
export function pickWorkableBoards<T extends { readonly ats: FreeAts; readonly token: string; readonly markets?: readonly string[] }>(
  boards: readonly T[],
  t = Date.now(),
): WorkablePick<T> {
  const workable = boards.filter((b) => b.ats === "workable");
  if (workable.length <= WORKABLE_BOARDS_PER_SWEEP) return { poll: [...boards], deferred: [] };
  const start = (Math.floor(t / SWEEP_SLOT_MS) * WORKABLE_BOARDS_PER_SWEEP) % workable.length;
  const queue = [...workable.slice(start), ...workable.slice(0, start)].sort(
    (a, b) => (turnAt.get(a.token) ?? 0) - (turnAt.get(b.token) ?? 0),
  );
  const dutch = queue.filter((b) => b.markets?.includes("NL"));
  const others = queue.filter((b) => !b.markets?.includes("NL"));
  const picked = dutch.slice(0, WORKABLE_BOARDS_PER_SWEEP - Math.min(OTHER_MARKET_SLOTS, others.length));
  picked.push(...others.slice(0, WORKABLE_BOARDS_PER_SWEEP - picked.length));
  const asked = new Set<T>(picked);
  return {
    poll: [...boards.filter((b) => b.ats !== "workable"), ...picked],
    deferred: queue.filter((b) => !asked.has(b)),
  };
}

/**
 * Records what each asked board did (a broken one waits its turn like the rest) and returns how many of the live boards did in the last 24 hours.
 * Undefined until one full turn has passed since the start, when the count would be too low to judge.
 */
export function noteWorkableAnswers(
  results: readonly { readonly ok: boolean; readonly status?: number; readonly board: { readonly ats: string; readonly token: string } }[],
  live: readonly { readonly ats: string; readonly token: string }[],
  t = Date.now(),
): number | undefined {
  trackingSince ??= t;
  for (const { ok, status, board } of results) {
    if (board.ats !== "workable" || (!ok && status === 429)) continue;
    turnAt.set(board.token, t);
    if (ok) answeredAt.set(board.token, t);
  }
  if (t - trackingSince < FULL_TURN_MS) return undefined;
  return live.filter((b) => b.ats === "workable" && t - (answeredAt.get(b.token) ?? -Infinity) <= DAY_MS).length;
}
