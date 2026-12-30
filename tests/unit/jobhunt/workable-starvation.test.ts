import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { sweepBoards } from "../../../src/tools/jobhunt/free-ats-source.js";

const SLOT = 30 * 60_000;

beforeEach(() => void vi.useFakeTimers({ now: Date.UTC(2026, 11, 30, 12) }));
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

/** T-124: Workable answers about 170 requests per 30-minute slot and refuses the rest, whatever the pacing. */
it("every Workable board is read within seven sweeps, with no rate-limit failures", async () => {
  let budget = 0;
  const read = new Set<string>();
  vi.stubGlobal("fetch", vi.fn(async (url: string) => {
    if (budget-- <= 0) return { ok: false, status: 429, headers: { get: () => null }, json: async () => ({}), text: async () => "" };
    read.add(/accounts\/([^?]+)/.exec(String(url))![1]!);
    return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ jobs: [] }), text: async () => '{"jobs":[]}' };
  }));
  const boards = Array.from({ length: 465 }, (_, i) => ({ name: `B${i}`, ats: "workable" as const, token: `b${i}`, markets: [i % 5 === 0 ? ("NL" as const) : ("UK" as const)] }));
  let failures = 0;
  let health: unknown;
  for (let i = 0; i < 7; i++) {
    budget = 170;
    const sweep = sweepBoards(boards);
    await vi.advanceTimersByTimeAsync(SLOT);
    const done = await sweep;
    failures += done.failures.length;
    health = done.platformHealth?.find((p) => p.ats === "workable");
  }
  expect({ read: read.size, failures }).toEqual({ read: 465, failures: 0 });
  expect(health).toMatchObject({ failed: 0, deferred: 305 });
}, 60_000);
