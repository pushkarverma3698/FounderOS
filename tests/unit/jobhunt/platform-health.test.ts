/** T-48: a platform fetching 0 boards must show in the ledger and the scoreboard. */
import { describe, it, expect, vi } from "vitest";

const rows: Record<string, unknown>[] = [];
vi.mock("../../../src/db/job-run-queries.js", () => ({ recordIngestRun: async (r: Record<string, unknown>) => void rows.push(r) }));

const { buildPlatformHealth, recordPlatformHealth, platformHealthLines, describePlatformError } = await import(
  "../../../src/tools/jobhunt/platform-health.js"
);

const b = (ats: string) => ({ ats });
const results = [
  { board: b("greenhouse"), ok: true, candidates: [1, 2, 3] },
  { board: b("greenhouse"), ok: true, candidates: [1] },
  { board: b("workday"), ok: false, status: 429, error: "x" },
  { board: b("workday"), ok: false, status: 429, error: "x" },
  { board: b("ashby"), ok: false, status: 404, error: "x" },
  { board: b("ashby"), ok: true, candidates: [] },
];

describe("platform health", () => {
  const onFile = [b("greenhouse"), b("greenhouse"), b("workday"), b("workday"), b("workday"), b("workday"), b("ashby"), b("ashby"), b("ashby")];
  const health = buildPlatformHealth(onFile, [b("ashby")], results, [{ board: b("workday") }]);

  it("counts boards on file, fetched, failed by status, dead, deferred and postings per platform", () => {
    expect(health.find((p) => p.ats === "greenhouse")).toMatchObject({ onFile: 2, fetched: 2, failed: 0, postings: 4 });
    expect(health.find((p) => p.ats === "workday")).toMatchObject({ onFile: 4, fetched: 0, failed: 2, failedByStatus: { "429": 2 }, deferred: 1 });
    expect(health.find((p) => p.ats === "ashby")).toMatchObject({ failedByStatus: { "404": 1 }, deadSkipped: 1 });
  });

  it("writes one row per platform, the zero-fetched one included", async () => {
    rows.length = 0;
    await recordPlatformHealth("sweep-1", health);
    const wd = rows.find((r) => r.feed === "free-ats-platform:workday");
    expect(rows).toHaveLength(3);
    expect(wd).toMatchObject({ requested: 4, returned: 0, errored: 2, screened: 0, error: "failed 429 x2; deferred 1" });
    expect(describePlatformError(health.find((p) => p.ats === "greenhouse")!)).toBeNull();
  });

  it("scoreboard names only platforms under 80% of live boards, in plain words", () => {
    const lines = platformHealthLines([
      { ats: "workday", requested: 4, returned: 0, error: "failed 429 x2; deferred 1" },
      { ats: "greenhouse", requested: 2, returned: 2, error: null },
      { ats: "ashby", requested: 5, returned: 4, error: "dead skipped 1" },
    ]);
    expect(lines).toEqual([]);
  });

  it("scoreboard flags a non-Workday platform under 80%, never Workday's by-design rotation slice", () => {
    const lines = platformHealthLines([
      { ats: "workday", requested: 395, returned: 40, error: null },
      { ats: "lever", requested: 10, returned: 3, error: "failed 500 x7" },
    ]);
    expect(lines).toEqual(["lever: only 3 of 10 boards fetched on the last sweep (30%), below the 80% target. 7 failed (500 x7)."]);
  });

  it("T-111: an empty reachable board counts as fetched and is counted apart from failures", () => {
    const h = buildPlatformHealth([b("personio"), b("personio"), b("personio")], [], [
      { board: b("personio"), ok: true, candidates: [] },
      { board: b("personio"), ok: true, candidates: [1] },
      { board: b("personio"), ok: false, status: 429, error: "x" },
    ], []);
    expect(h[0]).toMatchObject({ fetched: 2, empty: 1, failed: 1 });
    expect(describePlatformError(h[0]!)).toBe("failed 429 x1; empty 1");
  });

  it("T-111: the line says how many failed and why, and how many answered empty", () => {
    expect(platformHealthLines([
      { ats: "teamtailor", requested: 141, returned: 1, error: "failed 403 x132; dead skipped 8" },
      { ats: "personio", requested: 10, returned: 6, error: "failed 429 x2; empty 5; dead skipped 2" },
    ])).toEqual([
      "teamtailor: only 1 of 133 boards fetched on the last sweep (1%), below the 80% target. 132 failed (403 x132).",
      "personio: only 6 of 8 boards fetched on the last sweep (75%), below the 80% target. 2 failed (429 x2); 5 of the fetched answered with 0 jobs.",
    ]);
  });
});
