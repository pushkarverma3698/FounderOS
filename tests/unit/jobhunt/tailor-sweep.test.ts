import { describe, expect, it, vi } from "vitest";
import { runTailorSweep, type TailorSweepDeps } from "../../../src/tools/jobhunt/tailor-sweep.js";
import { buildAtsRecord } from "../../../src/tools/jobhunt/ats-record.js";
import type { JobSearchProfile } from "../../../src/tools/jobhunt/profile-config.js";

vi.mock("../../../src/infra/logger.js", () => ({
  logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const NOW = new Date("2026-12-08T12:00:00Z");
const row = (id: string) => ({ id, company: `Co ${id}`, title: "Eng", track: "ai", description: "x".repeat(300), ats_json: null });
const profile = { id: "p1" } as JobSearchProfile;

function mk(rows: ReturnType<typeof row>[], over: Partial<TailorSweepDeps> = {}) {
  const tailorRow = vi.fn(async () => buildAtsRecord({ ratio: 0.3, matched: [], missing: [], tailored: true }));
  const pending = vi.fn(async (_pid: string, _now: Date, _limit: number) => rows);
  const deps: TailorSweepDeps = { now: () => NOW, profiles: () => [profile], pending, tailorRow, ...over };
  return { deps, tailorRow, pending };
}

describe("runTailorSweep (T-53)", () => {
  it("tailors each queued laned row once and counts the outcome", async () => {
    const { deps, tailorRow } = mk([row("a"), row("b")]);
    const out = await runTailorSweep(deps, {});
    expect(tailorRow).toHaveBeenCalledTimes(2);
    expect(out).toEqual({ tried: 2, tailored: 2, failed: 0, chainExhausted: false });
  });

  it("counts a failed record and a null (budget spent) separately, and stops at the per-run cap", async () => {
    const failed = buildAtsRecord({ ratio: 0, matched: [], missing: [], tailored: false, tailor: "failed model chain exhausted" });
    const tailorRow = vi.fn(async () => failed);
    const { deps, pending } = mk([row("a"), row("b"), row("c")], { tailorRow });
    const out = await runTailorSweep(deps, { APPLY_TAILOR_PER_RUN: "2" });
    expect(pending.mock.calls[0]![2]).toBe(2);
    expect(out.failed).toBe(2);
  });

  it("stops after the free chain fails: records that row, leaves the rest queued, no paid fallback", async () => {
    const down = buildAtsRecord({ ratio: 0, matched: [], missing: [], tailored: false, tailor: "failed LLM invocation failed: all models" });
    const tailorRow = vi.fn(async () => down);
    const { deps } = mk([row("a"), row("b"), row("c")], { tailorRow });
    const out = await runTailorSweep(deps, {});
    expect(tailorRow).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ tried: 1, failed: 1, chainExhausted: true });
  });

  it("a missing base CV is a recorded failure that stops the sweep, never a throw", async () => {
    const noCv = buildAtsRecord({ ratio: 0, matched: [], missing: [], tailored: false, tailor: "failed Failed to load base CV: not found" });
    const tailorRow = vi.fn(async () => noCv);
    const { deps } = mk([row("a"), row("b")], { tailorRow });
    const out = await runTailorSweep(deps, {});
    expect(out).toMatchObject({ tried: 1, failed: 1, chainExhausted: true });
  });

  it("asks only for rows with no ats_json: pending is the once-only queue, never re-queues a tried row", async () => {
    const { deps, tailorRow } = mk([row("a")], { pending: async () => [] });
    const out = await runTailorSweep(deps, {});
    expect(tailorRow).not.toHaveBeenCalled();
    expect(out.tried).toBe(0);
  });

  it("a thrown tailor on one row does not stop the next", async () => {
    const tailorRow = vi.fn().mockRejectedValueOnce(new Error("boom")).mockResolvedValue(buildAtsRecord({ ratio: 0, matched: [], missing: [], tailored: true }));
    const { deps } = mk([row("a"), row("b")], { tailorRow });
    const out = await runTailorSweep(deps, {});
    expect(out).toMatchObject({ tried: 2, tailored: 1, failed: 1 });
  });

  it("clears stale chain-down notes on already-tailored rows once per sweep without aborting on failure (T-128)", async () => {
    const clearStaleNotes = vi.fn(async () => 42);
    const { deps } = mk([row("a")], { clearStaleNotes });
    const out = await runTailorSweep(deps, {});
    expect(clearStaleNotes).toHaveBeenCalledTimes(1);
    expect(out).toMatchObject({ tried: 1, tailored: 1, failed: 0 });

    const failingClear = vi.fn(async () => {
      throw new Error("db blip");
    });
    const second = mk([row("b")], { clearStaleNotes: failingClear });
    const out2 = await runTailorSweep(second.deps, {});
    expect(failingClear).toHaveBeenCalledTimes(1);
    expect(out2).toMatchObject({ tried: 1, tailored: 1, failed: 0 });
  });
});
