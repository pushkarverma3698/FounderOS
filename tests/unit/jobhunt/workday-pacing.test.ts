/**
 * #1377: Workday answered 429 to ~350 of ~390 boards per sweep. A stub Workday that 429s any
 * request arriving inside a window proves the fetch plan stays under the rate (fake timers, no network).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const { sweepBoards } = await import("../../../src/tools/jobhunt/free-ats-source.js");
const { createRequestGate, attemptsFor, resetWorkdayRotation } = await import("../../../src/tools/jobhunt/workday-pacing.js");
import { HttpStatusError } from "../../../src/tools/jobhunt/free-ats-transport.js";
import type { FreeBoard } from "../../../src/tools/jobhunt/free-boards.js";

const WINDOW_MS = 250; // stub limiter: two request starts closer than this earn a 429

function wdBoard(i: number): FreeBoard {
  return { name: `T${i}`, ats: "workday", token: `t${i}/wd5/site${i}`, markets: ["NL"] };
}

beforeEach(() => {
  vi.useFakeTimers();
  mockFetch.mockReset();
});
afterEach(() => vi.useRealTimers());

describe("workday pacing", () => {
  it("keeps Workday under the limiter's rate and finishes every board", async () => {
    let last = -Infinity;
    let rateLimited = 0;
    mockFetch.mockImplementation(async () => {
      const t = Date.now();
      const tooFast = t - last < WINDOW_MS;
      last = t;
      if (tooFast) {
        rateLimited++;
        return { ok: false, status: 429, json: async () => ({}), headers: new Headers(), body: { cancel: async () => {} } };
      }
      return { ok: true, status: 200, headers: new Headers(), json: async () => ({ total: 0, jobPostings: [] }) };
    });

    const boards = Array.from({ length: 40 }, (_, i) => wdBoard(i));
    const done = sweepBoards(boards); done.catch(() => {});
    await vi.runAllTimersAsync();
    const sweep = await done;

    expect(rateLimited).toBe(0);
    expect(sweep.failures).toEqual([]);
    expect(sweep.boardsPolled).toBe(10); // WORKDAY_BOARDS_PER_SWEEP
  });
});

describe("#1387 cross-sweep rotation and backoff", () => {
  const T_MS = 60 * 60_000; // stub limiter: 429 while >= N starts landed in the last hour
  const N = 100;
  const SLOT_MS = 30 * 60_000;
  const reply429 = () => ({ ok: false, status: 429, json: async () => ({}), headers: new Headers(), body: { cancel: async () => {} } });
  const reply200 = () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ total: 0, jobPostings: [] }) });

  it("a simulated day of 48 sweeps fetches every board, never overruns the slot, and fails < 40 boards a sweep", async () => {
    const starts: number[] = [];
    const fetched = new Set<string>();
    mockFetch.mockImplementation(async (url: string) => {
      const t = Date.now();
      while (starts.length && starts[0]! <= t - T_MS) starts.shift();
      const hot = starts.length >= N;
      starts.push(t); // a refused request still keeps the limiter hot
      if (hot) return reply429();
      fetched.add(String(url));
      return reply200();
    });
    resetWorkdayRotation();
    const boards = Array.from({ length: 390 }, (_, i) => wdBoard(i));
    let worst = 0;
    let slowest = 0;
    for (let s = 0; s < 48; s++) {
      const t0 = Date.now();
      const run = sweepBoards(boards);
      await vi.runAllTimersAsync();
      const sweep = await run;
      slowest = Math.max(slowest, Date.now() - t0);
      worst = Math.max(worst, sweep.failures.length);
      vi.setSystemTime(t0 + SLOT_MS);
    }
    expect(worst).toBeLessThan(40);
    expect(slowest).toBeLessThan(SLOT_MS);
    expect(fetched.size).toBe(390);
  });

  it("per-IP limiter (T-47): a day of 48 sweeps fetches >= 316 distinct boards of 392 and never asks more than 3 times after the limiter turns hot", async () => {
    // stub limiter: >= 8 request starts (refused ones count) inside 5 minutes means 429, for every tenant
    const W = 5 * 60_000;
    const starts: number[] = [];
    const fetched = new Set<string>();
    let worstRefused = 0;
    let refused = 0;
    mockFetch.mockImplementation(async (url: string) => {
      const t = Date.now();
      while (starts.length && starts[0]! <= t - W) starts.shift();
      const hot = starts.length >= 8;
      starts.push(t);
      if (hot) { refused++; return reply429(); }
      fetched.add(String(url));
      return reply200();
    });
    resetWorkdayRotation();
    const boards = Array.from({ length: 392 }, (_, i) => wdBoard(i));
    for (let s = 0; s < 48; s++) {
      const t0 = Date.now();
      refused = 0;
      const run = sweepBoards(boards);
      await vi.runAllTimersAsync();
      await run;
      worstRefused = Math.max(worstRefused, refused);
      vi.setSystemTime(t0 + SLOT_MS);
    }
    expect(worstRefused).toBeLessThanOrEqual(3); // T-80: 3 consecutive 429s end the sweep
    expect(fetched.size).toBeGreaterThanOrEqual(316);
  });

  it("3 consecutive 429s end Workday for the sweep (no retries, no double ask) and the next sweep moves on to other boards (T-80)", async () => {
    resetWorkdayRotation();
    mockFetch.mockImplementation(async () => reply429());
    const boards = Array.from({ length: 200 }, (_, i) => wdBoard(i));
    const urls = () => mockFetch.mock.calls.map((c) => String(c[0]));
    const first = sweepBoards(boards);
    await vi.runAllTimersAsync();
    const sweep = await first;
    const firstUrls = urls();
    expect(firstUrls.length).toBe(3); // T-80: 3 consecutive 429s end Workday for the sweep, no retries
    expect(sweep.failures.join()).not.toContain("budget spent");

    mockFetch.mockClear();
    vi.setSystemTime(Date.now() + 10 * 60_000); // still inside the 30 min backoff
    const second = sweepBoards(boards);
    await vi.runAllTimersAsync();
    await second;
    expect(urls().length).toBeGreaterThan(0);
    expect(urls().filter((u) => firstUrls.includes(u))).toEqual([]); // the rotation did not stick on the 429ed boards
  });
});

describe("createRequestGate", () => {
  function gate() {
    return createRequestGate({ baseGapMs: 100, maxGapMs: 1000, maxCooldownMs: 5000 });
  }

  it("spaces request starts by the gap", async () => {
    const g = gate();
    const starts: number[] = [];
    const all = Promise.all([1, 2, 3].map(() => g.run(async () => void starts.push(Date.now()))));
    await vi.runAllTimersAsync();
    await all;
    expect(starts[1]! - starts[0]!).toBeGreaterThanOrEqual(100);
    expect(starts[2]! - starts[1]!).toBeGreaterThanOrEqual(100);
  });

  it("a 429 cools the gate and a later success clears it (T-80); the sweep goes on", async () => {
    const t = { v: 0 };
    const g = createRequestGate({ baseGapMs: 100, maxGapMs: 1000, maxCooldownMs: 60_000, defaultCooldownMs: 30_000, now: () => t.v, sleep: async (ms) => { t.v += ms; } });
    await g.run(async () => { throw new HttpStatusError(429); }).catch(() => "429");
    expect(g.tripped()).toBe(false);
    const start = t.v;
    await expect(g.run(async () => t.v)).resolves.toBeGreaterThanOrEqual(30_000); // no Retry-After: 30 s cooldown
    expect(start).toBe(0);
    await g.run(async () => { throw new HttpStatusError(429, 5000); }).catch(() => "429");
    await g.run(async () => 1); // success resets the streak
    await g.run(async () => { throw new HttpStatusError(429); }).catch(() => "429");
    await g.run(async () => { throw new HttpStatusError(429); }).catch(() => "429");
    expect(g.tripped()).toBe(false);
  });

  it("3 consecutive 429s trip the gate: later requests fail fast, and reset() reopens it at the base gap", async () => {
    const g = gate();
    for (let i = 0; i < 3; i++) {
      const p = g.run(async () => { throw new HttpStatusError(429, 3000); }).catch(() => "429");
      await vi.runAllTimersAsync();
      await p;
    }
    expect(g.tripped()).toBe(true);
    const fn = vi.fn(async () => 1);
    await expect(g.run(fn)).rejects.toThrow(/paused/);
    expect(fn).not.toHaveBeenCalled();
    g.reset();
    expect(g.tripped()).toBe(false);
    expect(g.gapMs()).toBe(100);
  });

  it("gives Workday extra attempts and nobody else", () => {
    expect(attemptsFor("workday", 3)).toBeGreaterThan(3);
    expect(attemptsFor("greenhouse", 3)).toBe(3);
  });
});
