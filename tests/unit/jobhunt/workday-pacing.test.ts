/**
 * #1377: Workday answered 429 to ~350 of ~390 boards per sweep. A stub Workday that 429s any
 * request arriving inside a window proves the fetch plan stays under the rate (fake timers, no network).
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const { sweepBoards } = await import("../../../src/tools/jobhunt/free-ats-source.js");
const { createRequestGate, attemptsFor, resetWorkdayRotation, selectWorkdayBoards } = await import("../../../src/tools/jobhunt/workday-pacing.js");
import { HttpStatusError } from "../../../src/tools/jobhunt/free-ats-transport.js";
import type { FreeBoard } from "../../../src/tools/jobhunt/free-boards.js";

const WINDOW_MS = 250; // stub limiter: two request starts closer than this earn a 429

/** Not Dutch: a Dutch board adds one market request per read (workday-nl-first.test.ts). */
function wdBoard(i: number): FreeBoard {
  return { name: `T${i}`, ats: "workday", token: `t${i}/wd5/site${i}`, markets: ["DE"] };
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
    expect(sweep.boardsPolled).toBe(40); // WORKDAY_BOARDS_PER_SWEEP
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

  it("T-80: with Workday refusing ~95% of requests, every sweep still asks 40 boards and the rotation covers all of them", async () => {
    let n = 0;
    const asked = new Set<string>();
    mockFetch.mockImplementation(async (url: string) => {
      asked.add(String(url));
      return ++n % 20 === 0 ? reply200() : reply429();
    });
    resetWorkdayRotation();
    const boards = Array.from({ length: 392 }, (_, i) => wdBoard(i));
    for (let s = 0; s < 10; s++) {
      const t0 = Date.now();
      n = 0;
      mockFetch.mockClear();
      const run = sweepBoards(boards);
      await vi.runAllTimersAsync();
      await run;
      expect(mockFetch).toHaveBeenCalledTimes(40);
      vi.setSystemTime(t0 + SLOT_MS);
    }
    expect(asked.size).toBe(392);
  });

  it("T-80: 429s on every board never end the sweep, and the next sweep asks other boards", async () => {
    resetWorkdayRotation();
    mockFetch.mockImplementation(async () => reply429());
    const boards = Array.from({ length: 200 }, (_, i) => wdBoard(i));
    const urls = () => mockFetch.mock.calls.map((c) => String(c[0]));
    const first = sweepBoards(boards);
    await vi.runAllTimersAsync();
    const sweep = await first;
    const firstUrls = urls();
    expect(firstUrls.length).toBe(40);
    expect(sweep.failures.join()).not.toContain("budget spent");

    mockFetch.mockClear();
    vi.setSystemTime(Date.now() + 10 * 60_000);
    const second = sweepBoards(boards);
    await vi.runAllTimersAsync();
    await second;
    expect(urls().length).toBe(40);
    expect(urls().filter((u) => firstUrls.includes(u))).toEqual([]);
  });
});

describe("selectWorkdayBoards", () => {
  it("picks up to 40 Workday boards and leaves other platforms untouched", () => {
    resetWorkdayRotation();
    const boards = [...Array.from({ length: 100 }, (_, i) => wdBoard(i)), { name: "G", ats: "greenhouse" as const, token: "g", markets: ["NL"] }];
    const picked = selectWorkdayBoards(boards);
    expect(picked.filter((b) => b.ats === "workday")).toHaveLength(40);
    expect(picked.filter((b) => b.ats === "greenhouse")).toHaveLength(1);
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

  function timed(extra: { maxCooldownMs?: number } = {}) {
    const t = { v: 0 };
    const g = createRequestGate({ baseGapMs: 100, maxGapMs: 1000, maxCooldownMs: extra.maxCooldownMs ?? 60_000, now: () => t.v, sleep: async (ms) => { t.v += ms; } });
    return { t, g };
  }

  it("5 consecutive 429s on 5 different tenants do not stop the 6th board", async () => {
    const { g } = timed();
    for (let i = 0; i < 5; i++) await g.run(async () => { throw new HttpStatusError(429); }, `t${i}`).catch(() => "429");
    const fn = vi.fn(async () => "ok");
    await expect(g.run(fn, "t5")).resolves.toBe("ok");
    expect(fn).toHaveBeenCalledTimes(1);
    expect(g.trippedTenants()).toHaveLength(5);
  });

  it("a 429 without Retry-After leaves the gap at base and adds no cooldown", async () => {
    const { t, g } = timed();
    await g.run(async () => { throw new HttpStatusError(429); }, "a").catch(() => "429");
    expect(g.gapMs()).toBe(100);
    const before = t.v;
    await g.run(async () => 1, "b");
    expect(t.v - before).toBeLessThanOrEqual(100);
  });

  it("a 429 with Retry-After holds the next request that long, capped", async () => {
    const { t, g } = timed({ maxCooldownMs: 5000 });
    await g.run(async () => { throw new HttpStatusError(429, 3000); }, "a").catch(() => "429");
    await g.run(async () => 1, "b");
    expect(t.v).toBeGreaterThanOrEqual(3000);
    const capped = timed({ maxCooldownMs: 5000 });
    await capped.g.run(async () => { throw new HttpStatusError(429, 999_000); }, "a").catch(() => "429");
    await capped.g.run(async () => 1, "b");
    expect(capped.t.v).toBeGreaterThanOrEqual(5000);
    expect(capped.t.v).toBeLessThan(6000);
  });

  it("a second board of a 429ed tenant is deferred, not asked; reset() reopens it", async () => {
    const { g } = timed();
    await g.run(async () => { throw new HttpStatusError(429); }, "a").catch(() => "429");
    const fn = vi.fn(async () => 1);
    await expect(g.run(fn, "a")).rejects.toThrow(/paused/);
    expect(fn).not.toHaveBeenCalled();
    expect(g.tripped()).toBe(true);
    g.reset();
    expect(g.tripped()).toBe(false);
    expect(g.gapMs()).toBe(100);
  });

  it("gives Workday extra attempts and nobody else", () => {
    expect(attemptsFor("workday", 3)).toBeGreaterThan(3);
    expect(attemptsFor("greenhouse", 3)).toBe(3);
  });
});
