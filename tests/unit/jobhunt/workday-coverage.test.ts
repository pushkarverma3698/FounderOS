/**
 * T-40: the failure count hides Workday's lost coverage (a 429 pauses boards, and paused boards were
 * never counted). Coverage is boards actually fetched out of boards on file.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const { sweepBoards } = await import("../../../src/tools/jobhunt/free-ats-source.js");
const { resetWorkdayRotation, finishWorkdaySweep, selectWorkdayBoards, WORKDAY_BACKOFF_MAX_MS } = await import(
  "../../../src/tools/jobhunt/workday-pacing.js"
);
const { workdayCoverageLine } = await import("../../../src/tools/jobhunt/workday-coverage.js");
import type { FreeBoard } from "../../../src/tools/jobhunt/free-boards.js";

const wd = (i: number): FreeBoard => ({ name: `T${i}`, ats: "workday", token: `t${i}/wd5/site${i}`, markets: ["NL"] });
const reply429 = () => ({ ok: false, status: 429, json: async () => ({}), headers: new Headers(), body: { cancel: async () => {} } });
const reply200 = () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ total: 0, jobPostings: [] }) });

beforeEach(() => {
  vi.useFakeTimers();
  mockFetch.mockReset();
  resetWorkdayRotation();
});
afterEach(() => vi.useRealTimers());

describe("workday coverage metric", () => {
  it("a paused board counts as not fetched", async () => {
    mockFetch.mockImplementation(async () => reply429());
    const boards = Array.from({ length: 100 }, (_, i) => wd(i));
    const p = sweepBoards(boards);
    await vi.runAllTimersAsync();
    const sweep = await p;
    expect(sweep.workday?.total).toBe(100);
    expect(sweep.workday?.fetched).toBe(0); // every request got 429; the paused rest were never asked
    expect(sweep.boardsPolled).toBeLessThanOrEqual(4);
  });

  it("counts boards that answered", async () => {
    mockFetch.mockImplementation(async () => reply200());
    const boards = Array.from({ length: 100 }, (_, i) => wd(i));
    const p = sweepBoards(boards);
    await vi.runAllTimersAsync();
    const sweep = await p;
    expect(sweep.workday).toEqual({ total: 100, fetched: 40 });
  });

  it("backoff after repeated 429s never exceeds 2 hours", () => {
    for (let i = 0; i < 8; i++) finishWorkdaySweep(0, true, 0);
    expect(WORKDAY_BACKOFF_MAX_MS).toBe(2 * 60 * 60_000);
    expect(selectWorkdayBoards([wd(1)], WORKDAY_BACKOFF_MAX_MS + 1)).toHaveLength(1);
  });
});

describe("workdayCoverageLine", () => {
  it("says it in plain words", () => {
    expect(workdayCoverageLine({ sweeps: 48, fetched: 316, total: 395 })).toBe(
      "Workday: 316 of 395 boards fetched in the last 24 h (80%) over 48 sweeps.",
    );
  });
  it("caps at 100% and flags the low case", () => {
    expect(workdayCoverageLine({ sweeps: 48, fetched: 1920, total: 395 })).toContain("(100%)");
    expect(workdayCoverageLine({ sweeps: 10, fetched: 12, total: 395 })).toContain("below the 80% target");
    expect(workdayCoverageLine({ sweeps: 0, fetched: 0, total: 0 })).toBe("Workday: no sweep recorded in the last 24 h.");
  });
});
