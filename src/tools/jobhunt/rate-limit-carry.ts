/**
 * Boards a platform rate-limited (HTTP 429) after every in-sweep retry lead the next sweep (T-124).
 * A 429 is not a dead board (board-health.ts ignores it); it only means the host was busy. Asking
 * those boards first next time, while the host's budget is fresh, stops the same boards from
 * sitting at the back of the queue and failing again. In memory: a restart loses it, harmlessly.
 */
const carried = new Set<string>();
const keyOf = (b: { readonly ats: string; readonly token: string }): string => `${b.ats}/${b.token}`;

/** Stable reorder: boards carried from the last sweep first, the rest in their given order. */
export function carriedFirst<T extends { readonly ats: string; readonly token: string }>(boards: readonly T[]): T[] {
  return [...boards.filter((b) => carried.has(keyOf(b))), ...boards.filter((b) => !carried.has(keyOf(b)))];
}

/** Replace the carry set with this sweep's 429 failures. */
export function recordRateLimited(
  results: readonly { readonly ok: boolean; readonly status?: number; readonly board: { readonly ats: string; readonly token: string } }[],
): void {
  carried.clear();
  for (const r of results) if (!r.ok && r.status === 429) carried.add(keyOf(r.board));
}

export function resetRateLimitCarry(): void {
  carried.clear();
}
