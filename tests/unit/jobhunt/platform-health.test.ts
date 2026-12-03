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
    expect(lines).toEqual(["workday: only 0 of 4 boards fetched on the last sweep (0%), below the 80% target."]);
  });
});
