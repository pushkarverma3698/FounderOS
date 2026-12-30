import { describe, expect, it } from "vitest";
import { CHALLENGE_EVIDENCE, POST_CLICK_CHALLENGE_REASON } from "../../../src/tools/jobhunt/held-submit.js";
import {
  applyRelaneToFixture,
  formatReproTable,
  selectRelaneTargets,
  type RelaneCandidate,
} from "../../../scripts/jobhunt-relane-challenged.js";

const T0 = new Date("2026-12-30T05:00:00Z");
const mk = (id: string, over: Partial<RelaneCandidate> = {}): RelaneCandidate => ({
  id,
  company: `Co ${id}`,
  title: "Engineer",
  url: "https://jobs.lever.co/acme/1",
  apply_lane: "auto",
  applied_at: null,
  last_result: "unconfirmed",
  last_detail: `Clicked submit. ${CHALLENGE_EVIDENCE}`,
  last_result_at: T0,
  ...over,
});

describe("jobhunt-relane-challenged (T-153)", () => {
  it("selects only un-applied auto rows whose latest result reports a post-click challenge", () => {
    const fixture: RelaneCandidate[] = [
      // 9 post-click challenges on auto, un-applied (matches 2026-12-30 prod count)
      ...Array.from({ length: 6 }, (_, i) => mk(`l-${i}`, { url: `https://jobs.lever.co/co-${i}/1` })),
      ...Array.from({ length: 3 }, (_, i) => mk(`r-${i}`, { url: `https://co-${i}.recruitee.com/o/1` })),
      // 2 non-challenge unconfirmed rows (must stay on auto)
      mk("nc-1", { last_detail: "no confirmation banner" }),
      mk("nc-2", { last_detail: "This form runs a hidden bot check (reCAPTCHA or hCaptcha)" }),
      // 1 failed row (must stay untouched)
      mk("f-1", { last_result: "failed", last_detail: "Submit button disabled" }),
      // Already applied or already hand_off (must stay untouched)
      mk("app-1", { applied_at: T0 }),
      mk("ho-1", { apply_lane: "hand_off" }),
    ];

    const targets = selectRelaneTargets(fixture);
    expect(targets).toHaveLength(9);
    expect(targets.every((t) => t.apply_lane === "auto" && t.applied_at === null)).toBe(true);

    const after = applyRelaneToFixture(fixture);
    expect(after.filter((r) => r.apply_lane === "hand_off" && r.apply_lane_reason === POST_CLICK_CHALLENGE_REASON)).toHaveLength(9);
    expect(after.filter((r) => r.applied_at !== null)).toHaveLength(1); // only app-1
    expect(formatReproTable(fixture)).toContain("jobs.lever.co");
    expect(formatReproTable(after)).toContain("hand_off");
  });
});
