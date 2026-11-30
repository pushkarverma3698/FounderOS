import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const runPooledIngest = vi.fn();
const send = vi.fn(async () => undefined);
vi.mock("../../../src/infra/telegram-send.js", () => ({ sendToJobsChat: send, sendToChat: vi.fn() }));
vi.mock("../../../src/tools/jobhunt/ingest.js", () => ({ runPooledIngest }));
vi.mock("../../../src/tools/jobhunt/daily-brief.js", () => ({ buildDailyBrief: vi.fn(async () => undefined) }));
vi.mock("../../../src/tools/jobhunt/sheet-export.js", () => ({ exportJobSheet: vi.fn(async () => ({ ok: false, skipped: true, reason: "off" })) }));
vi.mock("../../../src/db/job-run-queries.js", () => ({ summariseSpend: async () => ({ runs: 0, returned: 0, screened: 0, passed: 0, costUsd: 0, failed: 0, fresh: 0 }) }));

const { runJobIngestSweep } = await import("../../../src/tools/jobhunt/sweep-runner.js");
const { SWEEP_FAILURE_REMINDER_MS, sweepFailureKey } = await import("../../../src/tools/jobhunt/sweep-failure-notice.js");

const DAY = 24 * 60 * 60 * 1000;
const START = new Date("2026-11-27T18:30:00Z").getTime();
let root: string;
const failed = (...failures: string[]) => ({ fetched: 0, failures, notes: [], newBoards: [] });
const sweepOn = async (day: number, out: unknown): Promise<void> => {
  vi.setSystemTime(START + day * DAY);
  runPooledIngest.mockResolvedValueOnce(out);
  await runJobIngestSweep();
};
const alerts = (): string[] => send.mock.calls.map((c) => String((c as unknown[])[0])).filter((t) => t.includes("Job sweep failed"));

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["Date"] });
  root = mkdtempSync(join(tmpdir(), "sweep-failure-"));
  vi.stubEnv("FOUNDEROS_DATA_ROOT", root);
  send.mockReset();
  send.mockResolvedValue(undefined);
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  rmSync(root, { recursive: true, force: true });
});

describe("Job sweep failed, once until it changes or recovers (T-32)", () => {
  it("sends the same failure once, even when its counts and order differ", async () => {
    await sweepOn(0, failed("indeed: 12 calls lost", "board x: returned HTTP 500"));
    await sweepOn(1, failed("board x: returned HTTP 500", "indeed: 9 calls lost"));
    expect(alerts()).toHaveLength(1);
  });

  it("sends a different failure at once, also when only the HTTP code changed", async () => {
    await sweepOn(0, failed("board x: returned HTTP 500"));
    await sweepOn(1, failed("board x: returned HTTP 403"));
    expect(alerts()).toHaveLength(2);
    expect(sweepFailureKey(["a HTTP 500"])).not.toBe(sweepFailureKey(["a HTTP 403"]));
  });

  it("sends it again after a sweep that worked", async () => {
    await sweepOn(0, failed("board x: returned HTTP 500"));
    await sweepOn(1, { fetched: 5, failures: [], notes: [], newBoards: [] });
    await sweepOn(2, failed("board x: returned HTTP 500"));
    expect(alerts()).toHaveLength(2);
  });

  it("repeats an unchanged failure after the reminder period", async () => {
    await sweepOn(0, failed("board x: returned HTTP 500"));
    await sweepOn(SWEEP_FAILURE_REMINDER_MS / DAY, failed("board x: returned HTTP 500"));
    expect(alerts()).toHaveLength(2);
  });

  it("retries after a failed send, and sends when the record is unreadable", async () => {
    send.mockRejectedValueOnce(new Error("tg down"));
    await expect(sweepOn(0, failed("x: HTTP 500"))).rejects.toThrow("tg down");
    await sweepOn(1, failed("x: HTTP 500"));
    expect(alerts()).toHaveLength(2);
    writeFileSync(join(root, "sweep-failure-notice.json"), "{broken");
    await sweepOn(2, failed("x: HTTP 500"));
    expect(alerts()).toHaveLength(3);
  });
});
