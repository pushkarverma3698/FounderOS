/** T-61: the scheduled sweep checks unchecked pass rows and records every verdict. */
import { describe, expect, it, vi } from "vitest";

vi.mock("../../../src/infra/logger.js", () => ({
  logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
const listDue = vi.fn();
vi.mock("../../../src/db/job-liveness-queries.js", () => ({ listLivenessDue: listDue }));
const refresh = vi.fn();
vi.mock("../../../src/tools/jobhunt/liveness-refresh.js", () => ({ refreshLiveness: refresh, LIVENESS_STALE_HOURS: 24 }));

const { runLivenessSweep } = await import("../../../src/tools/jobhunt/liveness-sweep.js");
const { JOBS_CRONS } = await import("../../../src/jobs/scheduler.js");

describe("runLivenessSweep", () => {
  it("hands due rows to refreshLiveness with a budget and reports counts", async () => {
    listDue.mockResolvedValue([{ id: "1" }, { id: "2" }]);
    refresh.mockResolvedValue({ rows: [], verified: 2, skipped: 0, alreadyFresh: 0 });
    const out = await runLivenessSweep();
    expect(refresh).toHaveBeenCalledWith([{ id: "1" }, { id: "2" }], expect.objectContaining({ budget: expect.any(Number) }));
    expect(out.verified).toBe(2);
  });
  it("does nothing when nothing is due", async () => {
    listDue.mockResolvedValue([]);
    refresh.mockClear();
    expect((await runLivenessSweep()).verified).toBe(0);
    expect(refresh).not.toHaveBeenCalled();
  });
  it("never sends Indeed rows (a paid Apify lookup) to the sweep", async () => {
    listDue.mockResolvedValue([{ id: "1", source: "indeed-ingest" }, { id: "2", source: "free-ats-ingest" }]);
    refresh.mockClear();
    refresh.mockResolvedValue({ rows: [], verified: 1, skipped: 0, alreadyFresh: 0 });
    await runLivenessSweep();
    expect(refresh).toHaveBeenCalledWith([{ id: "2", source: "free-ats-ingest" }], expect.anything());
  });
  it("asks the query to exclude Indeed before the LIMIT, so Indeed rows cannot starve the sweep (T-68)", async () => {
    listDue.mockClear();
    listDue.mockResolvedValue([{ id: "2", source: "free-ats-ingest" }]);
    await runLivenessSweep();
    expect(listDue).toHaveBeenCalledWith(expect.objectContaining({ excludeSources: ["indeed-ingest"] }));
  });
  it("is registered as a cron", () => {
    expect(JOBS_CRONS.some((c) => c.name === "liveness-sweep")).toBe(true);
  });
});
