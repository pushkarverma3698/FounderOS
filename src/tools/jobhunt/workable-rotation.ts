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
const SWEEP_SLOT_MS = 30 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/** When each board last answered. In memory: after a restart the start point moves with the clock instead. */
const answeredAt = new Map<string, number>();

export function resetWorkableRotation(): void {
  answeredAt.clear();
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
  const isDutch = (b: T): number => Number(b.markets?.includes("NL") ?? false);
  const queue = [...workable.slice(start), ...workable.slice(0, start)].sort(
    (a, b) => isDutch(b) - isDutch(a) || (answeredAt.get(a.token) ?? 0) - (answeredAt.get(b.token) ?? 0),
  );
  return {
    poll: [...boards.filter((b) => b.ats !== "workable"), ...queue.slice(0, WORKABLE_BOARDS_PER_SWEEP)],
    deferred: queue.slice(WORKABLE_BOARDS_PER_SWEEP),
  };
}

/** Records the boards that answered and returns how many different ones did in the last 24 hours. */
export function noteWorkableAnswers(tokens: Iterable<string>, t = Date.now()): number {
  for (const token of tokens) answeredAt.set(token, t);
  return [...answeredAt.values()].filter((at) => t - at <= DAY_MS).length;
}
