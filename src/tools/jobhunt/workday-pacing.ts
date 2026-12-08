/**
 * Workday request pacing — one shared gate for every Workday board fetch.
 *
 * WHY (issue #1377): from 2026-11-16 Workday answered HTTP 429 to ~350 of ~390 boards every
 * sweep. A per-board stagger plus 4 workers does not bound the request rate: each board pages
 * up to 5 times, and paging happens inside a worker with no spacing. Workday limits the caller
 * IP across all tenants, so the gate is global to Workday rather than per host.
 *
 * Behaviour: request STARTS are spaced `gapMs` apart. A 429 opens a cooldown (Retry-After when
 * given) that holds every Workday request, and doubles the gap up to `maxGapMs`; successes
 * shrink it back toward the base. Escalation happens once per cooldown, so four in-flight 429s
 * do not quadruple the gap.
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
  /** Cooldown a 429 without Retry-After opens (T-80: 30 s). Default: 4 gaps. */
  readonly defaultCooldownMs?: number;
  /** Consecutive 429s (no success between) that end Workday for the sweep (T-80: 3). Default 3. */
  readonly maxConsecutive429?: number;
  readonly now?: () => number;
  readonly sleep?: (ms: number) => Promise<void>;
}

export interface RequestGate {
  /** Run `fn` once it is this caller's turn; feeds the outcome back into the pacing. */
  run<T>(fn: () => Promise<T>, tenant?: string): Promise<T>;
  /** Start a sweep: base gap, no cooldown, budget counted from now. */
  reset(): void;
  /** True once a 429 paused any tenant for this sweep. */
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
  let trippedAll = false; // set after maxConsecutive429 429s in a row: Workday is done for the sweep
  let consecutive429 = 0;
  const maxConsecutive = opts.maxConsecutive429 ?? 3;

  async function acquire(tenant: string | undefined): Promise<void> {
    if (trippedAll || (tenant !== undefined && trippedSet.has(tenant))) throw new WorkdayPausedError();
    const at = Math.max(now(), nextAt, cooldownUntil);
    if (at > budgetEnd) throw new PacingBudgetError();
    nextAt = at + gap;
    for (let wait = at - now(); wait > 0; wait = Math.max(at, cooldownUntil) - now()) {
      await sleep(wait);
      if (trippedAll) throw new WorkdayPausedError(); // a 429 landed while this request waited its turn
      if (Math.max(at, cooldownUntil) > budgetEnd) throw new PacingBudgetError();
    }
  }

  function limited(retryAfterMs: number | undefined, tenant: string | undefined): void {
    // T-80: ending on the first 429 (T-47) turned partial coverage into none (0 boards for 12.5 h). A 429
    // cools the whole gate (per-IP limit) and the sweep goes on; only N 429s in a row end it.
    consecutive429++;
    if (consecutive429 >= maxConsecutive) trippedAll = true;
    if (tenant !== undefined) trippedSet.add(tenant);
    const t = now();
    if (t < cooldownUntil) return; // already cooling down for this burst
    gap = Math.min(gap * 2, opts.maxGapMs);
    const cooldown = Math.min(retryAfterMs ?? opts.defaultCooldownMs ?? gap * 4, opts.maxCooldownMs);
    cooldownUntil = t + cooldown;
    nextAt = Math.max(nextAt, cooldownUntil);
  }

  return {
    async run<T>(fn: () => Promise<T>, tenant?: string): Promise<T> {
      await acquire(tenant);
      try {
        const result = await fn();
        gap = Math.max(opts.baseGapMs, Math.floor(gap * 0.95));
        consecutive429 = 0;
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
      trippedAll = false;
      consecutive429 = 0;
      budgetEnd = opts.budgetMs === undefined ? Infinity : now() + opts.budgetMs;
    },
    tripped: () => trippedAll || trippedSet.size > 0,
    trippedTenants: () => [...trippedSet],
    gapMs: () => gap,
  };
}

/** one request start per 2.5 s at rest (T-47: 300 ms tripped the per-IP limit after ~5 requests); backs off to one per 8 s. */
export const workdayGate: RequestGate = createRequestGate({
  baseGapMs: 2_500,
  maxGapMs: 8_000,
  maxCooldownMs: 30_000,
  defaultCooldownMs: 30_000,
  maxConsecutive429: 3,
  budgetMs: 15 * 60_000, // half the 30-minute sweep slot; later requests fail fast
});

/** Run a board request through its platform's gate (only Workday has one). */
export function paced<T>(ats: FreeAts, fn: () => Promise<T>, gate: RequestGate = workdayGate, tenant?: string): Promise<T> {
  return ats === "workday" ? gate.run(fn, tenant) : fn();
}

/** Workday gets extra attempts for 5xx (a 429 is never retried: it trips the gate). */
export function attemptsFor(ats: FreeAts, base: number): number {
  return ats === "workday" ? base + 2 : base;
}

/** Boards picked per sweep, round-robin. Few and slow: the per-IP limit passed ~5-8 requests, then 429ed (T-47). */
export const WORKDAY_BOARDS_PER_SWEEP = 10;
/**
 * T-40: first probe one sweep slot after a 429, doubling to a 2 h cap (was 1 h to 12 h). The old
 * ladder spent most of a day paused: 395 boards at 40 per sweep need ~10 clean sweeps, so every
 * hour of pause is ~2 sweeps of lost rotation.
 */
const BACKOFF_FIRST_MS = 30 * 60_000;
export const WORKDAY_BACKOFF_MAX_MS = 2 * 60 * 60_000;

/** Kept across sweeps in this process: where the round-robin stopped, and each tenant's 429 backoff. */
let cursor = 0;
const tenantBackoff = new Map<string, { ms: number; until: number }>();

export function resetWorkdayRotation(): void {
  cursor = 0;
  tenantBackoff.clear();
}

/**
 * The boards to poll this sweep: non-Workday untouched, Workday capped and rotated. Tenants still
 * backing off a 429 are passed over, not waited for. The cursor moves past every board looked at
 * (T-47: it used to advance only by boards fetched, so a 429 on the leading boards re-picked them forever).
 */
export function selectWorkdayBoards<T extends { readonly ats: FreeAts; readonly token?: string }>(boards: readonly T[], t = Date.now()): T[] {
  const wd = boards.filter((b) => b.ats === "workday");
  const rest = boards.filter((b) => b.ats !== "workday");
  if (wd.length === 0) return rest;
  const start = cursor % wd.length;
  const picked: T[] = [];
  let scanned = 0;
  while (scanned < wd.length && picked.length < WORKDAY_BOARDS_PER_SWEEP) {
    const b = wd[(start + scanned) % wd.length]!;
    scanned++;
    const bo = tenantBackoff.get(workdayTenant(b.token ?? ""));
    if (bo && t < bo.until) continue;
    picked.push(b);
  }
  cursor += scanned;
  return [...rest, ...picked];
}

/** Boards picked but never asked (a 429 stopped the sweep) go back to the front of the rotation. */
export function rewindWorkdayCursor(unasked: number): void {
  cursor = Math.max(0, cursor - unasked);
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
