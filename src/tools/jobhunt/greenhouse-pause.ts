/**
 * Greenhouse pause-on-429 gate (T-157).
 *
 * 2026-12-30: 43 of 580 Greenhouse boards were refused with HTTP 429 in every sweep, and the
 * per-board retries spent more of the same budget. The host's window is not measured, so the
 * rule needs no measurement: on the FIRST 429 of a sweep stop all Greenhouse requests, wait the
 * Retry-After (30 s when absent, at most 90 s), then resume the rest at the same pace. A second
 * 429 after that pause defers every remaining board to the next sweep (carried first by
 * rate-limit-carry.ts) instead of spending more requests. A Greenhouse 429 is never retried per board.
 */
import { HttpStatusError } from "./free-ats-transport.js";

export const GREENHOUSE_PAUSE_DEFAULT_MS = 30_000;
export const GREENHOUSE_PAUSE_MAX_MS = 90_000;
const GAP_MS = 100; // same pace as PLATFORM_STAGGER_MS.greenhouse

/** Thrown for a board the gate did not ask; the sweep treats it as deferred and carries it. */
export class GreenhouseDeferredError extends Error {
  readonly status = 429;
  constructor() {
    super("Greenhouse paused for this sweep after a second 429");
    this.name = "GreenhouseDeferredError";
  }
}

export interface GreenhouseGate {
  run<T>(fn: () => Promise<T>): Promise<T>;
  /** Start a sweep: clear the state and switch the gate on. */
  reset(): void;
  /** End the sweep: later Greenhouse requests (hydration, one-off reads) pass straight through. */
  end(): void;
}

export function createGreenhouseGate(sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms))): GreenhouseGate {
  let active = false;
  let pauses = 0;
  let deferred = false;
  let resumeAt = 0;
  let nextStart = 0;
  const wait = async (): Promise<void> => {
    // Each start takes the next slot, so the resumed boards go out one per GAP_MS, not as a burst.
    const slot = Math.max(Date.now(), resumeAt, nextStart);
    nextStart = slot + GAP_MS;
    if (slot - Date.now() > 0) await sleep(slot - Date.now());
  };
  return {
    reset(): void {
      active = true; pauses = 0; deferred = false; resumeAt = 0; nextStart = 0;
    },
    end(): void {
      active = false;
    },
    async run<T>(fn: () => Promise<T>): Promise<T> {
      if (!active) return fn();
      for (;;) {
        if (deferred) throw new GreenhouseDeferredError();
        const before = pauses;
        await wait();
        if (deferred) throw new GreenhouseDeferredError();
        if (pauses !== before) continue; // a 429 opened a pause while this start slept: wait it out first
        const startedIn = pauses;
        try {
          return await fn();
        } catch (err) {
          if (!(err instanceof HttpStatusError) || err.status !== 429) throw err;
          if (startedIn < pauses) continue; // refused before the pause began: ask again once it ends
          if (pauses > 0) {
            deferred = true;
            throw new GreenhouseDeferredError();
          }
          pauses = 1;
          resumeAt = Date.now() + Math.min(err.retryAfterMs || GREENHOUSE_PAUSE_DEFAULT_MS, GREENHOUSE_PAUSE_MAX_MS);
          nextStart = resumeAt;
        }
      }
    },
  };
}

export const greenhouseGate: GreenhouseGate = createGreenhouseGate();
