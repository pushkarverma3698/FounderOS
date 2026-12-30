import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

// T-157. The host's window is unknown, so the fake host takes it as a parameter: it refuses once
// HOST_BUDGET requests were answered in the last `windowMs`. The fix must work for both lengths.
const HOST_BUDGET = 537;
const BOARDS = 580; // boards on file on 2026-12-30
const SWEEP_LIMIT_MS = 5 * 60_000;

let windowMs = 60_000;
const answered: number[] = [];
const hostAnswer = async () => {
  const now = Date.now();
  while (answered.length > 0 && now - (answered[0] as number) >= windowMs) answered.shift();
  if (answered.length >= HOST_BUDGET) return { ok: false, status: 429, headers: new Headers(), json: async () => ({}), body: { cancel: async () => {} } };
  answered.push(now);
  return { ok: true, status: 200, headers: new Headers(), json: async () => ({ jobs: [] }) };
};
const mockFetch = vi.fn(hostAnswer);
vi.stubGlobal("fetch", mockFetch);
const { sweepBoards, fetchBoard } = await import("../../../src/tools/jobhunt/free-ats-source.js");
const { resetRateLimitCarry } = await import("../../../src/tools/jobhunt/rate-limit-carry.js");

const boards = (n: number) => Array.from({ length: n }, (_, i) => ({ name: `B${i}`, ats: "greenhouse" as const, token: `g${i}`, markets: ["NL"] as never }));

async function sweep(n: number) {
  const started = Date.now();
  const pending = sweepBoards(boards(n));
  await vi.runAllTimersAsync();
  const result = await pending;
  return { result, elapsed: Date.now() - started };
}

describe("greenhouse sweep against a host that refuses past its budget (T-157)", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    answered.length = 0;
    mockFetch.mockReset();
    mockFetch.mockImplementation(hostAnswer);
    resetRateLimitCarry();
  });
  afterEach(() => vi.useRealTimers());

  it("window 60 s: pauses once, then reads every board with no 429 failure, inside five minutes", async () => {
    windowMs = 60_000;
    const { result, elapsed } = await sweep(BOARDS);
    expect(result.failures.filter((f) => f.includes("429")).length).toBeLessThanOrEqual(5);
    expect(result.failures).toEqual([]);
    expect(result.boardsPolled).toBe(BOARDS);
    expect(elapsed).toBeLessThan(SWEEP_LIMIT_MS);
  });

  it("window 300 s: a second 429 defers the rest (carried, not failed) and stops spending requests", async () => {
    windowMs = 300_000;
    const { result, elapsed } = await sweep(BOARDS);
    expect(result.failures).toEqual([]);
    expect(result.boardsPolled).toBeLessThan(BOARDS);
    expect(result.boardsPolled).toBeGreaterThanOrEqual(HOST_BUDGET - 8);
    expect(mockFetch.mock.calls.length).toBeLessThan(HOST_BUDGET + 40); // no per-board retry burst
    expect(elapsed).toBeLessThan(SWEEP_LIMIT_MS);
  });

  it("does not retry a greenhouse 429 per board", async () => {
    windowMs = 300_000;
    mockFetch.mockImplementation(async () => ({ ok: false, status: 429, headers: new Headers(), json: async () => ({}), body: { cancel: async () => {} } }));
    const { result } = await sweep(1);
    // one ask, one pause, one re-ask after the pause: never the 3 per-board attempts plus a pause each
    expect(mockFetch.mock.calls.length).toBe(2);
    expect(result.failures).toEqual([]);
  });

  it("after a deferred sweep, a read outside a sweep (hydration, one-off) is asked, not refused", async () => {
    windowMs = 300_000;
    await sweep(BOARDS);
    answered.length = 0; // host recovered
    const read = fetchBoard(boards(1)[0]!);
    await vi.runAllTimersAsync();
    expect((await read).ok).toBe(true);
  });

  it("Retry-After 0 still pauses instead of deferring at once", async () => {
    windowMs = 300_000;
    let n = 0;
    mockFetch.mockImplementation(async () => (n++ < 1
      ? { ok: false, status: 429, headers: new Headers({ "retry-after": "0" }), json: async () => ({}), body: { cancel: async () => {} } }
      : { ok: true, status: 200, headers: new Headers(), json: async () => ({ jobs: [] }) }));
    const started = Date.now();
    const { result } = await sweep(3);
    expect(result.boardsPolled).toBe(3);
    expect(Date.now() - started).toBeGreaterThanOrEqual(30_000);
  });
});
