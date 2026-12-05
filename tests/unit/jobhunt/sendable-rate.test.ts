import { describe, expect, it } from "vitest";
import { computeSendableRates, platformKey, rateForUrl, sendableLine, sendableScoreboardLines } from "../../../src/tools/jobhunt/sendable-rate.js";
import { rankRows } from "../../../src/tools/jobhunt/daily-brief.js";
import { countScoreboard, formatScoreboard } from "../../../src/tools/jobhunt/apply-scoreboard.js";
import { renderRow } from "../../../src/tools/jobhunt/brief-row.js";
import type { JobApplication } from "../../../src/db/schema.js";

const GH = "https://job-boards.greenhouse.io/acme/jobs/1";
const SR = "https://jobs.smartrecruiters.com/Acme/1";
const many = (url: string, lanes: string[]) => lanes.map((lane) => ({ url, lane }));

describe("sendable rate per platform (T-54)", () => {
  it("groups by platform, then host", () => {
    expect(platformKey(GH)).toBe("greenhouse");
    expect(platformKey("https://www.careers.example.com/j/1")).toBe("careers.example.com");
    expect(platformKey("https://x.myworkdayjobs.com/j")).toBe("x.myworkdayjobs.com");
    expect(platformKey(null)).toBeNull();
  });

  it("measures auto + needs_you against hand_off, and ignores platforms with too little history", () => {
    const rates = computeSendableRates([
      ...many(GH, ["auto", "needs_you", "hand_off", "hand_off", "needs_you"]),
      ...many(SR, ["hand_off", "hand_off", "hand_off", "hand_off", "auto"]),
      ...many("https://jobs.lever.co/a/1", ["auto", "auto"]),
      { url: GH, lane: null },
    ]);
    expect(rateForUrl(rates, GH)?.rate).toBeCloseTo(0.6);
    expect(rateForUrl(rates, SR)?.rate).toBeCloseTo(0.2);
    expect(rateForUrl(rates, "https://jobs.lever.co/a/2")).toBeNull();
    expect(sendableLine(rates, GH)).toBe("we can send about 60% of Greenhouse roles");
    expect(sendableLine(rates, "https://jobs.lever.co/a/2")).toBeNull();
    expect(sendableScoreboardLines(rates)).toEqual(["Greenhouse: 60% sendable (3 of 5)", "SmartRecruiters: 20% sendable (1 of 5)"]);
  });

  const rates = computeSendableRates([...many(GH, ["auto", "auto", "auto", "auto", "hand_off"]), ...many(SR, ["hand_off", "hand_off", "hand_off", "hand_off", "auto"])]);
  const NOW = new Date("2026-12-05T10:00:00Z");
  const app = (id: string, url: string, description: string) =>
    ({ id, company: id, title: "Eng", track: "backend", description, url, salary_status: "pass", created_at: NOW, posted_at: NOW }) as unknown as JobApplication;
  const cvs = new Map([["backend", "TypeScript Postgres Go"]]);

  it("breaks a tie in fit by the sendable rate", () => {
    const rows = [app("sr", SR, "TypeScript Postgres"), app("gh", GH, "TypeScript Postgres")];
    expect(rankRows(rows, cvs, NOW, undefined, rates).map((r) => r.row.id)).toEqual(["gh", "sr"]);
    expect(rankRows(rows, cvs, NOW).map((r) => r.row.id)).toEqual(["sr", "gh"]);
  });

  it("keeps fit primary: a better match on a low-rate platform stays first", () => {
    const rows = [app("gh", GH, "TypeScript"), app("sr", SR, "TypeScript Postgres Go")];
    expect(rankRows(rows, cvs, NOW, undefined, rates).map((r) => r.row.id)).toEqual(["sr", "gh"]);
  });

  it("prints the rate on the brief row and per platform on the scoreboard", () => {
    const row = { id: "x", company: "Acme", title: "Eng", track: "backend", verdict: "pass", route: "nl", country: "NL", url: GH, overlap: { matched: [], missing: [], ratio: 0 }, liveness: "live", gates: [], legacyGates: false, ageDays: 0, sendableNote: sendableLine(rates, GH) } as never;
    expect(renderRow(row, 1, null, "do_today")).toContain("we can send about 80% of Greenhouse roles");
    const board = countScoreboard({ caught: [], waitingLanes: [], attempts: 0, submitted: [], results: [], sendableRates: rates });
    expect(formatScoreboard("", board).join("\n")).toContain("Greenhouse: 80% sendable (4 of 5)");
  });
});
