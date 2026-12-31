import { describe, expect, it } from "vitest";
import type { ApplyProfile } from "../../../src/tools/jobhunt/apply-profile.js";
import { judgeRow, labelsFromReason, losesAllQuestions, summarise } from "../../../scripts/jobhunt-relane-needs-you.js";

const profile: ApplyProfile = {
  first_name: "Test", last_name: "Candidate", email: "test@example.test", phone: "+31 6 12345678",
  answers: { highest_degree: "B.Tech in Computer Science, Example Institute, 2019", current_company: "Example BV" },
};
const row = (id: string, reason: string) => ({ id, company: "Acme", apply_lane_reason: reason });

describe("needs_you dry re-lane report", () => {
  it("reads labels and the truncation marker from the reason", () => {
    expect(labelsFromReason("3 required question(s) unanswered: Degree; School; Visa (+2 more)")).toEqual({
      labels: ["Degree", "School", "Visa"], truncated: true,
    });
    expect(labelsFromReason("Greenhouse emails a confirmation code at submit; you type it in").labels).toEqual([]);
  });
  it("a row loses all questions only when every label is answered and none is hidden", () => {
    expect(losesAllQuestions(judgeRow(row("a", "3 required question(s) unanswered: Discipline; School; End date year"), profile))).toBe(true);
    expect(losesAllQuestions(judgeRow(row("b", "2 required question(s) unanswered: School; Why us?"), profile))).toBe(false);
    expect(losesAllQuestions(judgeRow(row("c", "7 required question(s) unanswered: School (+6 more)"), profile))).toBe(false);
  });
  it("counts the Repro rows before and after", () => {
    const s = summarise(
      [row("a", "2 required question(s) unanswered: Discipline; School"), row("b", "1 required question(s) unanswered: Nationality")],
      profile,
    );
    expect(s).toMatchObject({ total: 2, losingAll: 1, reproBefore: 2, reproAfter: 1 });
    expect(s.verdicts[1]!.open).toEqual(["Nationality"]);
  });
});
