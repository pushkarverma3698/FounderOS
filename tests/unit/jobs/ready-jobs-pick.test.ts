/** Which 5 jobs he gets each morning (T-145): submit-ready only, never repeated, 3 NL and 2 India first. */
import { describe, expect, it, vi } from "vitest";
import type { JobApplication } from "../../../src/db/schema.js";
import { fillReadyJobs, rankReadyJobs, readyScore } from "../../../src/jobs/ready-jobs-pick.js";

const NOW = new Date("2026-12-29T03:20:00Z");
const hoursAgo = (h: number): Date => new Date(NOW.getTime() - h * 3_600_000);
const ats = (matched: number, missing: number): string =>
  JSON.stringify({ matchedSkills: Array.from({ length: matched }, (_, i) => `m${i}`), missingSkills: Array.from({ length: missing }, (_, i) => `x${i}`), tailored: true });

let n = 0;
function row(over: Partial<JobApplication> = {}): JobApplication {
  n += 1;
  return {
    id: `row-${n}`, company: `Company ${n}`, title: "Engineer", url: `https://jobs.example/${n}`, country: "NL", sponsor_verdict: "sponsor",
    stage: "screened", applied_at: null, skipped_at: null, liveness: "live", liveness_checked_at: hoursAgo(5), tailor_status: "tailored",
    tailored_cv_s3_key: `cv/${n}.pdf`, apply_lane: "hand_off", apply_lane_reason: "Bot check", brief_rank: n, ats_json: ats(8, 2), ...over,
  } as JobApplication;
}
const ids = (rows: readonly JobApplication[]): string[] => rows.map((r) => r.id);

describe("rankReadyJobs", () => {
  it.each<[string, Partial<JobApplication>]>([
    ["already applied", { applied_at: hoursAgo(1) }],
    ["skipped", { skipped_at: hoursAgo(1) }],
    ["in another stage", { stage: "applied" }],
    ["not confirmed live", { liveness: "unknown" }],
    ["checked too long ago", { liveness_checked_at: hoursAgo(73) }],
    ["never checked", { liveness_checked_at: null }],
    ["without a tailored CV", { tailor_status: "failed" }],
    ["with no CV file", { tailored_cv_s3_key: null }],
    ["with no link", { url: null }],
    ["on a site with no employer form", { url: "https://himalayas.app/companies/x/jobs/y" }],
    ["already sent by auto-send", { apply_lane: "auto", apply_lane_reason: "auto-sent 2026-12-28" }],
    ["a weak match", { ats_json: ats(2, 8) }],
    ["with no match record", { ats_json: null }],
  ])("leaves out a job %s", (_why, over) => {
    const good = row();
    expect(ids(rankReadyJobs([row(over), good], {}, NOW))).toEqual([good.id]);
  });

  it("puts the best match first and does not let 1 skill of 1 beat 9 of 11", () => {
    const thin = row({ ats_json: ats(1, 0), country: "IN" });
    const solid = row({ ats_json: ats(9, 2), country: "IN" });
    const mid = row({ ats_json: ats(5, 3), country: "IN" });
    expect(readyScore(solid)).toBeGreaterThan(readyScore(thin));
    expect(ids(rankReadyJobs([thin, mid, solid], {}, NOW))).toEqual([solid.id, mid.id]);
  });

  it("prefers a licensed sponsor in the Netherlands at equal match", () => {
    const uncertain = row({ sponsor_verdict: "uncertain" });
    const sponsor = row();
    expect(ids(rankReadyJobs([uncertain, sponsor], {}, NOW))).toEqual([sponsor.id, uncertain.id]);
  });

  it("shows one role per company, however the name is written", () => {
    const best = row({ company: "Match Worn", ats_json: ats(9, 1) });
    expect(ids(rankReadyJobs([row({ company: "MATCH-WORN" }), best], {}, NOW))).toEqual([best.id]);
  });

  it("never repeats a role, and rests its company for 7 days", () => {
    const shownRow = row({ company: "Acme" });
    const sibling = row({ company: "Acme" });
    const shown = (daysAgo: number) => ({ [shownRow.id]: { at: hoursAgo(daysAgo * 24).toISOString(), company: "Acme" } });
    expect(rankReadyJobs([shownRow, sibling], shown(2), NOW)).toEqual([]);
    expect(ids(rankReadyJobs([shownRow, sibling], shown(8), NOW))).toEqual([sibling.id]);
  });
});

describe("fillReadyJobs", () => {
  const same = async (r: JobApplication): Promise<string> => r.id;

  it("takes 3 Dutch and 2 Indian jobs even when one market fills the top", async () => {
    const nl = Array.from({ length: 6 }, () => row());
    const india = Array.from({ length: 3 }, () => row({ country: "IN" }));
    expect(await fillReadyJobs([...nl, ...india], same)).toEqual(ids([...nl.slice(0, 3), ...india.slice(0, 2)]));
  });

  it("fills up to 5 from whatever is left when a market is short", async () => {
    const nl = Array.from({ length: 6 }, () => row());
    const remote = row({ country: null });
    expect(await fillReadyJobs([remote, ...nl], same)).toEqual(ids([...nl.slice(0, 3), remote, nl[3]!]));
  });

  it("gives the place of a job it cannot prepare to the next one, and tries each job once", async () => {
    const nl = Array.from({ length: 7 }, () => row());
    const prepare = vi.fn(async (r: JobApplication) => (r === nl[0] ? null : r.id));
    expect(await fillReadyJobs(nl, prepare)).toEqual(ids(nl.slice(1, 6)));
    expect(prepare).toHaveBeenCalledTimes(6);
  });
});
