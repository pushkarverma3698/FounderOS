/**
 * T-87: auto rows held with "not auto-sent: resolved from an aggregator" before T-85 turned the send on
 * were never re-opened (listLaneCandidates needs apply_lane IS NULL). With AUTO_APPLY_SEND_RESOLVED on they are candidates again.
 */
import { describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { HELD_RESOLVED_MARK, isShadowCandidate, type LaneCandidateRow } from "../../../src/tools/jobhunt/apply-lane.js";
import { resolvedAutoSendOn } from "../../../src/tools/jobhunt/shadow-apply.js";

const captured: { where?: SQL } = {};
vi.mock("../../../src/db/client.js", () => {
  const chain = {
    select: () => chain,
    from: () => chain,
    where: (w: SQL) => {
      captured.where = w;
      return chain;
    },
    orderBy: () => chain,
    limit: async () => [],
  };
  return { getDb: () => chain };
});
const { listLaneCandidates } = await import("../../../src/db/job-apply-lane-queries.js");

const NOW = new Date("2026-12-10T12:00:00Z");
const hoursAgo = (h: number): Date => new Date(NOW.getTime() - h * 3_600_000);
const PASS = JSON.stringify([{ gate: "Sponsor", status: "pass", evidence: "x" }]);
const held = (over: Partial<LaneCandidateRow> = {}): LaneCandidateRow => ({
  gate_json: PASS, created_at: hoursAgo(40), applied_at: null, skipped_at: null, liveness: "unknown",
  apply_lane_at: hoursAgo(34), apply_lane: "auto", apply_lane_reason: `4 of 5 fields filled; ${HELD_RESOLVED_MARK}`, ...over,
});

describe("held auto rows", () => {
  it("are candidates when the resolved-send flag is on, not when off", () => {
    expect(isShadowCandidate(held(), NOW, resolvedAutoSendOn({ AUTO_APPLY_SEND_RESOLVED: "on" }))).toBe(true);
    expect(isShadowCandidate(held(), NOW, resolvedAutoSendOn({}))).toBe(false);
    expect(isShadowCandidate(held(), NOW)).toBe(false);
  });
  it("never reopen an auto row without the held reason, or one already applied or claimed", () => {
    expect(isShadowCandidate(held({ apply_lane_reason: "4 of 5 fields filled" }), NOW, true)).toBe(false);
    expect(isShadowCandidate(held({ apply_lane_reason: null }), NOW, true)).toBe(false);
    expect(isShadowCandidate(held({ apply_lane: "needs_you" }), NOW, true)).toBe(false);
    expect(isShadowCandidate(held({ applied_at: hoursAgo(1) }), NOW, true)).toBe(false);
    expect(isShadowCandidate(held({ apply_lane_at: hoursAgo(2) }), NOW, true)).toBe(false);
  });
  it("the SQL selects held rows only with the flag on", async () => {
    const sqlOf = async (on?: boolean) => {
      await listLaneCandidates("p", NOW, on);
      return new PgDialect().sqlToQuery(captured.where as SQL);
    };
    const off = await sqlOf(false);
    expect(off.sql).not.toContain("apply_lane\" = $");
    expect(off.params).not.toContain(`%; ${HELD_RESOLVED_MARK}`);
    const on = await sqlOf(true);
    expect(on.params).toContain(`%; ${HELD_RESOLVED_MARK}`);
    expect(on.params).toContain("auto");
    expect(on.params.some((p) => p instanceof Date)).toBe(false);
  });
});
