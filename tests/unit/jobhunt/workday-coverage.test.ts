/**
 * T-40: the failure count hides Workday's lost coverage (a 429 pauses boards, and paused boards were
 * never counted). Coverage is boards actually fetched out of boards on file.
 */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { mkdtempSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const dataDir = mkdtempSync(join(tmpdir(), "wd-cov-"));
process.env["FOUNDEROS_DATA_ROOT"] = dataDir;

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
const { workdayCoverageLine, recordWorkdayCoverage, resetWorkdayCoverage, workdayCoverageStatePath, workdayFetchedToday, workdayTrackingSince } = await import("../../../src/tools/jobhunt/workday-coverage.js");
import type { FreeBoard } from "../../../src/tools/jobhunt/free-boards.js";

const wd = (i: number): FreeBoard => ({ name: `T${i}`, ats: "workday", token: `t${i}/wd5/site${i}`, markets: ["DE"] });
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
    expect(sweep.workday?.fetched).toBe(0); // every request got 429
    expect(mockFetch).toHaveBeenCalledTimes(40); // T-80: 429s never end the sweep; all 40 picked boards are asked once
  });

  it("T-80: a 429 on the first board pauses only its tenant and the later boards are still fetched", async () => {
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
    expect(second[0]!.token).toBe("t40/wd5/site40");
  });

  it("T-47: a tenant backing off is passed over, the rest fill the sweep", () => {
    const boards = Array.from({ length: 100 }, (_, i) => wd(i));
    finishWorkdaySweep(["t0"], [], 0);
    const picked = selectWorkdayBoards(boards, 60_000);
    expect(picked).toHaveLength(40);
    expect(picked.some((b) => b.token.startsWith("t0/"))).toBe(false);
  });

  it("counts boards that answered", async () => {
    mockFetch.mockImplementation(async () => reply200());
    const boards = Array.from({ length: 100 }, (_, i) => wd(i));
    const p = sweepBoards(boards);
    await vi.runAllTimersAsync();
    const sweep = await p;
    expect(sweep.workday).toMatchObject({ total: 100, fetched: 40 });
    expect(sweep.workday?.fetchedKeys).toHaveLength(40);
  });

  it("total excludes a dead board the planner dropped", async () => {
    mockFetch.mockImplementation(async () => reply200());
    const boards = Array.from({ length: 10 }, (_, i) => wd(i));
    await workdayFetchedToday(); // real file read, before the fake clock runs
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
    expect(workdayCoverageLine({ sweeps: 48, fetched: 35, total: 395 })).toBe(
      "Workday: 35 of 395 boards fetched in the last 24 h over 48 sweeps.",
    );
  });
  it("is below target under 35 boards and not at or above 35", () => {
    expect(workdayCoverageLine({ sweeps: 10, fetched: 34, total: 395 })).toContain("below the 35-board target");
    expect(workdayCoverageLine({ sweeps: 10, fetched: 35, total: 395 })).not.toContain("below");
    expect(workdayCoverageLine({ sweeps: 10, fetched: 50, total: 395 })).not.toContain("below");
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
  it("says at least when coverage has been tracked under 24 h", () => {
    expect(workdayCoverageLine({ sweeps: 5, fetched: 36, total: 395, trackedMs: 3 * 3_600_000 })).toBe(
      "Workday: at least 36 of 395 boards fetched in the last 24 h over 5 sweeps.",
    );
  });
  it("is plain when coverage has been tracked 24 h or more", () => {
    expect(workdayCoverageLine({ sweeps: 48, fetched: 36, total: 395, trackedMs: 24 * 3_600_000 })).toBe(
      "Workday: 36 of 395 boards fetched in the last 24 h over 48 sweeps.",
    );
  });
});

describe("coverage survives a restart (T-80)", () => {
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
    writeFileSync(workdayCoverageStatePath(), "{}"); // damaged: starts empty
  });

  it("keeps boards fetched in the last 24 h after a restart and drops older ones", async () => {
    await run(keys(0, 30), at(0));
    await run(keys(30, 10), at(20));
    resetWorkdayCoverage(); // restart
    const row = await run(keys(100, 5), at(25)); // t0..t29 are 25 h old
    expect(row).toMatchObject({ returned: 15, screened: 5 });
    expect(await workdayTrackingSince()).toBe(JSON.parse(readFileSync(workdayCoverageStatePath(), "utf8")).since);
  });

  it("a damaged file starts empty and does not throw", async () => {
    writeFileSync(workdayCoverageStatePath(), "not json{");
    resetWorkdayCoverage();
    await expect(run(keys(0, 3), at(0))).resolves.toMatchObject({ returned: 3 });
    expect(JSON.parse(readFileSync(workdayCoverageStatePath(), "utf8")).since).toBe(at(0).getTime());
  });

  it("a report and a sweep racing on the first call after a restart keep the saved boards (T-113)", async () => {
    const since = at(-5).getTime();
    writeFileSync(workdayCoverageStatePath(), JSON.stringify({ version: 1, since, fetched: { a: at(-1).getTime(), b: at(-1).getTime(), c: at(-1).getTime() } }));
    resetWorkdayCoverage();
    await Promise.all([workdayTrackingSince(at(0).getTime()), run(["d"], at(0))]);
    const file = JSON.parse(readFileSync(workdayCoverageStatePath(), "utf8"));
    expect(Object.keys(file.fetched).sort()).toEqual(["a", "b", "c", "d"]);
    expect(file.since).toBe(since);
  });
});
