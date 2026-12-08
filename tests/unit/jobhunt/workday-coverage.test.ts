/**
 * T-40: the failure count hides Workday's lost coverage (a 429 pauses boards, and paused boards were
 * never counted). Coverage is boards actually fetched out of boards on file.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const rows: Record<string, unknown>[] = [];
vi.mock("../../../src/db/job-run-queries.js", () => ({ recordIngestRun: async (r: Record<string, unknown>) => void rows.push(r) }));
vi.mock("../../../src/tools/jobhunt/board-health.js", async (orig) => {
  const actual = await orig<typeof import("../../../src/tools/jobhunt/board-health.js")>();
  return {
    ...actual,
    // the planner drops one dead Workday board (t0) and keeps the rest
    planBoardPolls: async (boards: { token: string }[]) => ({
      poll: boards.filter((b) => b.token !== "t0/wd5/site0"),
      skipped: boards.filter((b) => b.token === "t0/wd5/site0"),
    }),
    recordBoardOutcomes: async () => undefined,
  };
});
const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const { sweepBoards } = await import("../../../src/tools/jobhunt/free-ats-source.js");
const { resetWorkdayRotation, finishWorkdaySweep, selectWorkdayBoards, WORKDAY_BACKOFF_MAX_MS } = await import(
  "../../../src/tools/jobhunt/workday-pacing.js"
);
const { workdayCoverageLine, recordWorkdayCoverage, resetWorkdayCoverage } = await import("../../../src/tools/jobhunt/workday-coverage.js");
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
    expect(mockFetch).toHaveBeenCalledTimes(3); // T-80: 3 consecutive 429s end the sweep, not the first
  });

  it("T-80: a 429 on the first board cools the gate and the later boards are still fetched", async () => {
    mockFetch.mockImplementation(async (url: string) => (String(url).includes("//t1.") ? reply429() : reply200()));
    const boards = Array.from({ length: 6 }, (_, i) => wd(i + 1));
    const p = sweepBoards(boards);
    await vi.runAllTimersAsync();
    const sweep = await p;
    expect(sweep.workday?.fetched).toBe(5); // t1 429ed; t2..t6 fetched after the cooldown
    expect(mockFetch).toHaveBeenCalledTimes(6);
  });

  it("T-47: the sweep after a 429 on the leading board starts on a different board", () => {
    const boards = Array.from({ length: 100 }, (_, i) => wd(i));
    const first = selectWorkdayBoards(boards, 0);
    expect(first[0]!.token).toBe("t0/wd5/site0");
    finishWorkdaySweep(["t0"], [], 0); // t0 returned 429, nothing fetched
    const second = selectWorkdayBoards(boards, 31 * 60_000); // backoff over, t0 eligible again
    expect(second[0]!.token).toBe("t10/wd5/site10");
  });

  it("T-47: a tenant backing off is passed over, the rest fill the sweep", () => {
    const boards = Array.from({ length: 100 }, (_, i) => wd(i));
    finishWorkdaySweep(["t0"], [], 0);
    const picked = selectWorkdayBoards(boards, 60_000);
    expect(picked).toHaveLength(10);
    expect(picked.some((b) => b.token.startsWith("t0/"))).toBe(false);
  });

  it("counts boards that answered", async () => {
    mockFetch.mockImplementation(async () => reply200());
    const boards = Array.from({ length: 100 }, (_, i) => wd(i));
    const p = sweepBoards(boards);
    await vi.runAllTimersAsync();
    const sweep = await p;
    expect(sweep.workday).toMatchObject({ total: 100, fetched: 10 });
    expect(sweep.workday?.fetchedKeys).toHaveLength(10);
  });

  it("total excludes a dead board the planner dropped", async () => {
    mockFetch.mockImplementation(async () => reply200());
    const boards = Array.from({ length: 10 }, (_, i) => wd(i));
    const p = sweepBoards(boards, {} as never);
    await vi.runAllTimersAsync();
    expect((await p).workday?.total).toBe(9);
  });

  it("backoff after repeated 429s never exceeds 2 hours", () => {
    for (let i = 0; i < 8; i++) finishWorkdaySweep(["t1"], [], 0);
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
  it("flags the low case", () => {
    expect(workdayCoverageLine({ sweeps: 10, fetched: 12, total: 395 })).toContain("below the 80% target");
    expect(workdayCoverageLine({ sweeps: 0, fetched: 0, total: 0 })).toBe("Workday: no sweep recorded in the last 24 h.");
  });
});

describe("recordWorkdayCoverage counts distinct boards", () => {
  const keys = (from: number, n: number) => Array.from({ length: n }, (_, i) => `t${from + i}`);
  const t0 = new Date("2026-12-03T00:00:00Z");
  const at = (h: number) => new Date(t0.getTime() + h * 3_600_000);
  const run = async (k: string[], now: Date) => {
    await recordWorkdayCoverage("s", { total: 395, fetched: k.length, fetchedKeys: k }, now);
    return rows.at(-1);
  };
  beforeEach(() => {
    resetWorkdayCoverage();
    rows.length = 0;
  });

  it("the same 40 boards fetched again and again stay 40", async () => {
    let row;
    for (let i = 0; i < 10; i++) row = await run(keys(0, 40), at(i));
    expect(row).toMatchObject({ requested: 395, returned: 40, screened: 40 });
  });
  it("different boards accumulate", async () => {
    await run(keys(0, 40), at(0));
    const row = await run(keys(40, 40), at(1));
    expect(row).toMatchObject({ returned: 80, screened: 40 });
  });
  it("boards older than 24 h drop out", async () => {
    await run(keys(0, 40), at(0));
    await run(keys(40, 40), at(12));
    const row = await run(keys(80, 10), at(25));
    expect(row).toMatchObject({ returned: 50, screened: 10 });
  });
  it("says at least when the process has been up under 24 h", () => {
    expect(workdayCoverageLine({ sweeps: 5, fetched: 316, total: 395, uptimeMs: 3 * 3_600_000 })).toBe(
      "Workday: at least 316 of 395 boards fetched in the last 24 h (80%) over 5 sweeps.",
    );
  });
  it("is plain when the process has been up 24 h or more", () => {
    expect(workdayCoverageLine({ sweeps: 48, fetched: 316, total: 395, uptimeMs: 24 * 3_600_000 })).toBe(
      "Workday: 316 of 395 boards fetched in the last 24 h (80%) over 48 sweeps.",
    );
  });
});
