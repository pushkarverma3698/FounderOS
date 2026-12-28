/**
 * Postings whose detail page was refused, kept for the next sweeps (T-149).
 *
 * A posting that reaches hydration already passed every filter. Workday refuses most detail requests
 * too, and its board is not read again for a day, so without this a wanted role was dropped until
 * then. In memory only: after a restart the next read of the board finds the posting again.
 */
import type { NormalizedJob } from "./adapters/types.js";

const KEEP_MS = 72 * 60 * 60_000;
/** Detail requests carried into one sweep; the pacing gate spaces them. */
export const MAX_PENDING_PER_SWEEP = 20;

const pending = new Map<string, { readonly job: NormalizedJob; readonly since: number }>();
const keyOf = (job: NormalizedJob): string => `${job.board.ats}/${job.board.token}/${job.externalId}`;

export function rememberRefusedBody(job: NormalizedJob, now = Date.now()): void {
  const key = keyOf(job);
  const since = pending.get(key)?.since ?? now;
  pending.delete(key); // re-added at the end, so the longest-waiting one is tried first
  pending.set(key, { job, since });
}

export function forgetRefusedBody(job: NormalizedJob): void {
  pending.delete(keyOf(job));
}

/** Refused postings to try again, without the ones this sweep already found. */
export function pendingBodies(found: readonly NormalizedJob[], now = Date.now()): NormalizedJob[] {
  for (const [key, p] of pending) if (now - p.since > KEEP_MS) pending.delete(key);
  const have = new Set(found.map(keyOf));
  return [...pending].filter(([key]) => !have.has(key)).slice(0, MAX_PENDING_PER_SWEEP).map(([, p]) => p.job);
}

export function resetPendingBodies(): void {
  pending.clear();
}
