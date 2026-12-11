import { describe, expect, it, vi } from "vitest";
import { isLocationOnlyAggregator, rescreenLocationOnly, type RescreenDeps, type RescreenRow } from "../../../src/tools/jobhunt/location-rescreen.js";
import { isShadowCandidate } from "../../../src/tools/jobhunt/apply-lane.js";
import { PUSHKAR_PROFILE } from "../../../src/tools/jobhunt/profile-config.js";
import type { FreeBoard } from "../../../src/tools/jobhunt/free-boards.js";
import type { FreeCandidate } from "../../../src/tools/jobhunt/free-ats-source.js";

vi.mock("../../../src/infra/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../../src/db/job-location-rescreen-queries.js", () => ({ listFlaggedAggregatorRows: vi.fn(), recordRescreenedGates: vi.fn() }));

const NOW = new Date("2026-12-09T12:00:00Z");
const acme: FreeBoard = { name: "Acme B.V.", ats: "greenhouse", token: "acme", markets: [] };
const posting = (location: string, description: string | null = null): FreeCandidate =>
  ({ board: acme, externalId: "1", title: "Senior Engineer", url: "https://boards.greenhouse.io/acme/jobs/1", location, postedAt: null, description }) as FreeCandidate;

const gates = (location: "flag" | "pass", experience: "flag" | "pass" = "pass") =>
  JSON.stringify([
    { gate: "Location", status: location, evidence: "The posting never says where the work is based" },
    { gate: "Sponsor", status: "pass", evidence: "x" },
    { gate: "Experience", status: experience, evidence: "x" },
  ]);
const row = (over: Partial<RescreenRow> = {}): RescreenRow & { created_at: Date; applied_at: null; skipped_at: null; liveness: string; apply_lane_at: null } => ({
  id: "r1", company: "Acme", title: "Senior Engineer", url: "https://himalayas.app/companies/acme/jobs/x", gate_json: gates("flag"),
  created_at: new Date(NOW.getTime() - 3_600_000), applied_at: null, skipped_at: null, liveness: "unknown", apply_lane_at: null, ...over,
});
const deps = (candidate: FreeCandidate | null, persist = vi.fn(async () => undefined)): RescreenDeps => ({
  resolve: {
    redirect: async (url) => ({ url, outcome: "blocked", status: 403 }),
    boards: () => [acme],
    fetchBoard: async () => ({ ok: true, candidates: candidate ? [candidate] : [] }),
    register: vi.fn(async () => undefined),
  },
  persist,
});

describe("T-86 Location re-screen of aggregator rows", () => {
  it("selects only aggregator rows whose one open gate is Location", () => {
    expect(isLocationOnlyAggregator(row())).toBe(true);
    expect(isLocationOnlyAggregator(row({ gate_json: gates("flag", "flag") }))).toBe(false);
    expect(isLocationOnlyAggregator(row({ url: "https://boards.greenhouse.io/acme/jobs/1" }))).toBe(false);
  });

  it("employer location in the Netherlands passes the gate and the row becomes a shadow candidate", async () => {
    const persist = vi.fn(async () => undefined);
    const before = row();
    expect(isShadowCandidate(before, NOW)).toBe(false);
    const out = await rescreenLocationOnly([before], PUSHKAR_PROFILE, deps(posting("Amsterdam, Netherlands"), persist));
    expect(out).toHaveLength(1);
    expect(isShadowCandidate(out[0] as typeof before, NOW)).toBe(true);
    expect(persist).toHaveBeenCalledWith("r1", out[0]?.gate_json);
    expect(before.url).toContain("himalayas"); // URL left for the existing resolve step
  });

  it("falls back to the posting text through country-infer", async () => {
    const out = await rescreenLocationOnly([row()], PUSHKAR_PROFILE, deps(posting("", "Location: Amsterdam. Build things with us.")));
    expect(out).toHaveLength(1);
  });

  it("no location stays flagged", async () => {
    const persist = vi.fn(async () => undefined);
    expect(await rescreenLocationOnly([row()], PUSHKAR_PROFILE, deps(posting(""), persist))).toHaveLength(0);
    expect(persist).not.toHaveBeenCalled();
  });

  it("two countries stay flagged", async () => {
    expect(await rescreenLocationOnly([row()], PUSHKAR_PROFILE, deps(posting("Amsterdam, Netherlands or Berlin, Germany")))).toHaveLength(0);
  });

  it("a foreign location stays flagged; no employer match stays flagged", async () => {
    expect(await rescreenLocationOnly([row()], PUSHKAR_PROFILE, deps(posting("Bogota, Colombia")))).toHaveLength(0);
    expect(await rescreenLocationOnly([row()], PUSHKAR_PROFILE, deps(null))).toHaveLength(0);
  });
});
