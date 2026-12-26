import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const fetchAts = vi.fn();
const fetchIndeed = vi.fn();
vi.mock("../../../src/tools/jobhunt/ats-source.js", async (orig) => ({ ...(await orig<object>()), fetchAtsPostings: fetchAts }));
vi.mock("../../../src/tools/jobhunt/indeed-source.js", async (orig) => ({ ...(await orig<object>()), fetchIndeedPostings: fetchIndeed }));
vi.mock("../../../src/tools/jobhunt/spend-gate.js", () => ({ checkSweepBudget: async () => ({ ok: true, reason: "ok" }) }));
vi.mock("../../../src/tools/jobhunt/ingest-ledger.js", () => ({ recordQueryCost: vi.fn(async () => undefined) }));
vi.mock("../../../src/tools/jobhunt/board-harvest.js", () => ({
  startBoardHarvest: () => ({}),
  collectBoardTokens: () => undefined,
  flushBoardHarvest: async () => [],
}));

const send = vi.fn(async () => undefined);
vi.mock("../../../src/infra/telegram-send.js", () => ({ sendToJobsChat: send, sendToChat: vi.fn() }));
const runPooledIngest = vi.fn();
vi.mock("../../../src/tools/jobhunt/daily-brief.js", () => ({ buildDailyBrief: vi.fn(async () => undefined) }));
vi.mock("../../../src/tools/jobhunt/sheet-export.js", () => ({ exportJobSheet: vi.fn(async () => ({ ok: false, skipped: true, reason: "off" })) }));
vi.mock("../../../src/db/job-run-queries.js", () => ({ summariseSpend: async () => ({ runs: 0, returned: 0, screened: 0, passed: 0, costUsd: 0, failed: 0, fresh: 0 }) }));

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "apify-off-"));
  vi.stubEnv("FOUNDEROS_DATA_ROOT", root);
  fetchAts.mockReset();
  fetchIndeed.mockReset();
  send.mockReset();
  send.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("Apify token rejected (T-114)", () => {
  it("makes one Apify call, no actor runs, and records 'Apify off: token rejected'", async () => {
    fetchAts.mockResolvedValue({ ok: false, error: 'Apify actor returned HTTP 401: {"error":"user-or-token-not-found"}' });
    const { runPooledIngest: real } = await import("../../../src/tools/jobhunt/ingest.js");
    const out = await real({ limit: 80, includeIndeed: true });
    expect(fetchAts).toHaveBeenCalledTimes(1);
    expect(fetchIndeed).not.toHaveBeenCalled();
    expect(out.apifyOff).toBe(true);
    expect(out.notes).toContain("Apify off: token rejected");
    expect(out.failures).toEqual([]);
  });

  it("tells the chat once when it turns off and once when it is back, never 'Job sweep failed'", async () => {
    vi.doMock("../../../src/tools/jobhunt/ingest.js", () => ({ runPooledIngest }));
    vi.resetModules();
    const { runJobIngestSweep } = await import("../../../src/tools/jobhunt/sweep-runner.js");
    const off = { fetched: 0, failures: [], notes: ["Apify off: token rejected"], newBoards: [], apifyOff: true };
    runPooledIngest.mockResolvedValue(off);
    await runJobIngestSweep();
    await runJobIngestSweep();
    runPooledIngest.mockResolvedValue({ fetched: 5, failures: [], notes: [], newBoards: [] });
    await runJobIngestSweep();
    const texts = send.mock.calls.map((c) => String((c as unknown[])[0]));
    expect(texts.filter((t) => t.includes("Apify sources are off"))).toHaveLength(1);
    expect(texts.filter((t) => t.includes("Apify sources are back on"))).toHaveLength(1);
    expect(texts.some((t) => t.includes("Job sweep failed"))).toBe(false);
  });

  it("shows the state on the scoreboard", async () => {
    const { countScoreboard, formatScoreboard } = await import("../../../src/tools/jobhunt/apply-scoreboard.js");
    const base = { caught: [], waitingLanes: [], attempts: 0, submitted: [], results: [] };
    const on = formatScoreboard("", countScoreboard({ ...base, apifyOff: true })).join("\n");
    const off = formatScoreboard("", countScoreboard(base)).join("\n");
    expect(on).toContain("Apify sources: off (token rejected)");
    expect(off).not.toContain("Apify sources");
  });
});
