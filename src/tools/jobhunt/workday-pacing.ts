/**
 * Workday request pacing — one shared gate for every Workday board fetch.
 *
 * WHY (issue #1377): from 2026-11-16 Workday answered HTTP 429 to ~350 of ~390 boards every
 * sweep. A per-board stagger plus 4 workers does not bound the request rate: each board pages
 * up to 5 times, and paging happens inside a worker with no spacing. Workday limits the caller
 * IP across all tenants, so the gate is global to Workday rather than per host.
 *
 * T-80 measured fact: from the VPS Workday answers 429 to ~92-96% of requests whatever the pacing,
 * even the first request after 30 minutes idle. So a 429 is not a rate signal to back off from;
 * it is a per-request refusal and the other boards still get asked.
 *
 * Behaviour: request STARTS are spaced `gapMs` apart. A 429 pauses only its own tenant for the
 * rest of the sweep. Only a 429 that carries Retry-After opens a cooldown (capped at
 * `maxCooldownMs`) that holds every Workday request and doubles the gap up to `maxGapMs`;
 * successes shrink the gap back toward the base. Escalation happens once per cooldown.
 */
import { HttpStatusError } from "./free-ats-transport.js";
import type { FreeAts } from "./free-boards.js";

/** Thrown (never retried) when a request's turn would start past the sweep's pacing budget. */
export class PacingBudgetError extends Error {
  constructor() {
    super("Workday pacing budget spent");
    this.name = "PacingBudgetError";
  }
}

/** Message of the error a tripped gate throws; the sweep counts these boards as deferred, not failed. */
export const WORKDAY_PAUSED_MSG = "Workday paused for this sweep after a 429";

/** Workday tenant of a board token (`tenant/wdN/site`): a 429 pauses this tenant only (T-47). */
export function workdayTenant(token: string): string {
  return token.split("/")[0] ?? token;
}

/** Thrown (never retried) once a 429 has ended Workday for the current sweep (#1387). */
export class WorkdayPausedError extends Error {
  constructor() {
    super(WORKDAY_PAUSED_MSG);
    this.name = "WorkdayPausedError";
  }
}

export interface RequestGateOptions {
  /** Time from sweep start after which no new request may start. Counted from `reset()`. */
  readonly budgetMs?: number;
  readonly baseGapMs: number;
  readonly maxGapMs: number;
  readonly maxCooldownMs: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface RequestGate {
  /** Run `fn` once it is this caller's turn; feeds the outcome back into the pacing. */
  run<T>(fn: () => Promise<T>, tenant?: string): Promise<T>;
  /** Start a sweep: base gap, no cooldown, budget counted from now. */
  reset(): void;
  /** True once a 429 paused any tenant for this sweep (the sweep itself goes on). */
  tripped(): boolean;
  /** Tenants a 429 paused for this sweep (T-47: other tenants keep going). */
  trippedTenants(): string[];
  /** Current spacing, for tests and logs. */
  gapMs(): number;
}

export function createRequestGate(opts: RequestGateOptions): RequestGate {
  const now = opts.now ?? (() => Date.now());
  const sleep = opts.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));
  let gap = opts.baseGapMs;
  let nextAt = 0;
  let cooldownUntil = 0;
  let budgetEnd = Infinity; // unbounded until the first reset()
  const trippedSet = new Set<string>();

  async function acquire(tenant: string | undefined): Promise<void> {
    if (tenant !== undefined && trippedSet.has(tenant)) throw new WorkdayPausedError();
    const at = Math.max(now(), nextAt, cooldownUntil);
    if (at > budgetEnd) throw new PacingBudgetError();
    nextAt = at + gap;
    for (let wait = at - now(); wait > 0; wait = Math.max(at, cooldownUntil) - now()) {
      await sleep(wait);
      if (tenant !== undefined && trippedSet.has(tenant)) throw new WorkdayPausedError(); // its tenant 429ed while it waited
      if (Math.max(at, cooldownUntil) > budgetEnd) throw new PacingBudgetError();
    }
  }

  function limited(retryAfterMs: number | undefined, tenant: string | undefined): void {
    // T-80: Workday 429s ~95% of VPS requests at any pace, so a 429 pauses its tenant only. Ending the
    // sweep after N 429s (#1478) cut asks from ~40 to ~4 per sweep. Only an explicit Retry-After cools the gate.
    if (tenant !== undefined) trippedSet.add(tenant);
    if (retryAfterMs === undefined) return;
    const t = now();
    if (t < cooldownUntil) return; // already cooling down for this burst
    gap = Math.min(gap * 2, opts.maxGapMs);
    cooldownUntil = t + Math.min(retryAfterMs, opts.maxCooldownMs);
    nextAt = Math.max(nextAt, cooldownUntil);
  }

  return {
    async run<T>(fn: () => Promise<T>, tenant?: string): Promise<T> {
      await acquire(tenant);
      try {
        const result = await fn();
        gap = Math.max(opts.baseGapMs, Math.floor(gap * 0.95));
        return result;
      } catch (err) {
        if (err instanceof HttpStatusError && err.status === 429) limited(err.retryAfterMs, tenant);
        throw err;
      }
    },
    reset() {
      gap = opts.baseGapMs;
      nextAt = 0;
      cooldownUntil = 0;
      trippedSet.clear();
      budgetEnd = opts.budgetMs === undefined ? Infinity : now() + opts.budgetMs;
    },
    tripped: () => trippedSet.size > 0,
    trippedTenants: () => [...trippedSet],
    gapMs: () => gap,
  };
}

/** one request start per 2.5 s at rest; a Retry-After 429 backs off to one per 8 s. */
export const workdayGate: RequestGate = createRequestGate({
  baseGapMs: 2_500,
  maxGapMs: 8_000,
  maxCooldownMs: 30_000,
  budgetMs: 15 * 60_000, // half the 30-minute sweep slot; later requests fail fast
});

/** Run a board request through its platform's gate (only Workday has one). */
export function paced<T>(ats: FreeAts, fn: () => Promise<T>, gate: RequestGate = workdayGate, tenant?: string): Promise<T> {
  return ats === "workday" ? gate.run(fn, tenant) : fn();
}

/** Workday gets extra attempts for 5xx (a 429 is never retried: it pauses its tenant). */
export function attemptsFor(ats: FreeAts, base: number): number {
  return ats === "workday" ? base + 2 : base;
}

/** Boards picked per sweep: 40 starts at the 2.5 s gap is ~100 s, well inside the budget (T-80). */
export const WORKDAY_BOARDS_PER_SWEEP = 40;
/** Slots kept for boards outside the Netherlands, so they still rotate (T-149). */
const OTHER_MARKET_SLOTS = 4;
const SWEEP_SLOT_MS = 30 * 60_000;
/**
 * T-40: first probe one sweep slot after a 429, doubling to a 2 h cap (was 1 h to 12 h). The old
 * ladder spent most of a day paused: 395 boards at 40 per sweep need ~10 clean sweeps, so every
 * hour of pause is ~2 sweeps of lost rotation.
 */
const BACKOFF_FIRST_MS = 30 * 60_000;
export const WORKDAY_BACKOFF_MAX_MS = 2 * 60 * 60_000;

/** Kept across sweeps in this process: when each board was last asked, and each tenant's 429 backoff. */
const lastAsked = new Map<string, number>();
const tenantBackoff = new Map<string, { ms: number; until: number }>();

export function resetWorkdayRotation(): void {
  lastAsked.clear();
  tenantBackoff.clear();
}

/**
 * The boards to poll this sweep: non-Workday untouched, Workday capped. Order: not read in the last
 * 24 h first, then the longest since asked; Dutch boards take all but OTHER_MARKET_SLOTS (T-149:
 * the plain round-robin re-read the ~20 boards that always answer five times a day). Ties, as after
 * a restart, start at a point that moves with the clock, so the head of the file is not favoured.
 * Tenants still backing off a 429 are passed over, not waited for.
 */
export function selectWorkdayBoards<T extends { readonly ats: FreeAts; readonly token?: string; readonly markets?: readonly string[] }>(
  boards: readonly T[],
  t = Date.now(),
  fetchedToday: ReadonlySet<string> = new Set(),
): T[] {
  const rest = boards.filter((b) => b.ats !== "workday");
  const wd = boards.filter((b) => b.ats === "workday");
  if (wd.length === 0) return rest;
  const token = (b: T): string => b.token ?? "";
  const start = (Math.floor(t / SWEEP_SLOT_MS) * WORKDAY_BOARDS_PER_SWEEP) % wd.length;
  const queue = [...wd.slice(start), ...wd.slice(0, start)]
    .filter((b) => t >= (tenantBackoff.get(workdayTenant(token(b)))?.until ?? 0))
    .sort(
      (a, b) =>
        Number(fetchedToday.has(token(a))) - Number(fetchedToday.has(token(b))) ||
        (lastAsked.get(token(a)) ?? 0) - (lastAsked.get(token(b)) ?? 0),
    );
  const dutch = queue.filter((b) => b.markets?.includes("NL"));
  const others = queue.filter((b) => !b.markets?.includes("NL"));
  const dutchSlots = WORKDAY_BOARDS_PER_SWEEP - Math.min(OTHER_MARKET_SLOTS, others.length);
  const picked = dutch.slice(0, dutchSlots);
  picked.push(...others.slice(0, WORKDAY_BOARDS_PER_SWEEP - picked.length));
  for (const b of picked) lastAsked.set(token(b), Math.max(t, 1)); // 0 means never asked
  return [...rest, ...picked];
}

/** Boards picked but never asked (their tenant was paused) go back to the front of the queue. */
export function requeueWorkdayBoards(tokens: Iterable<string>): void {
  for (const token of tokens) lastAsked.set(token, -1); // ahead of boards never asked
}

/** After a sweep: a tenant that 429ed doubles its own backoff; one fetched cleanly clears it. */
export function finishWorkdaySweep(trippedTenants: Iterable<string>, fetchedTenants: Iterable<string>, t = Date.now()): void {
  const tripped = new Set(trippedTenants);
  for (const tenant of tripped) {
    const prev = tenantBackoff.get(tenant)?.ms ?? 0;
    const ms = prev === 0 ? BACKOFF_FIRST_MS : Math.min(prev * 2, WORKDAY_BACKOFF_MAX_MS);
    tenantBackoff.set(tenant, { ms, until: t + ms });
  }
  for (const tenant of fetchedTenants) if (!tripped.has(tenant)) tenantBackoff.delete(tenant);
}
