import { describe, expect, it } from "vitest";
import { drawSample, looksOnTrack, offTrackScoreboardLine, summariseOffTrack } from "../../../src/tools/jobhunt/off-track-sample.js";
import { classifyTrack } from "../../../src/tools/jobhunt/tracks.js";
import { getProfile } from "../../../src/tools/jobhunt/profile-config.js";

const tech = { skillsDictionaryName: "tech" } as const;
const finance = { skillsDictionaryName: "finance" } as unknown as Parameters<typeof looksOnTrack>[1];

// Real titles from the 2026-12-06 sample, all dropped as off_track and all correctly so.
const MUST_STAY_OFF_TRACK = [
  "Enterprise Solutions Engineer, West", "Senior Solutions Engineer", "Strategic Solutions Engineer, West",
  "Senior Security GRC Engineer", "Staff Security Vulnerability Management Engineer", "Principal Security Architect",
  "Software Test Engineer I (Systems Test)", "QA Engineer Intern (3-month Internship)", "Sr. Electrical Test Engineer I",
  "Demo Engineer", "Project Engineer", "Technical Success Manager II", "Technical GTM Recruiter", "Engineering Leader",
  "Technical Program Manager, LLM Infrastructure", "Atlassian Senior Consultant - Cloud Practice",
  "Senior Data Center Operations Manager", "Senior Project Manager (Software Implementation)",
  "Forward Deployed Product Manager, Life Sciences", "Account Executive - Enterprise Sales", "Senior Visual Designer (Brand & Design Systems)",
];

describe("looksOnTrack", () => {
  it.each(MUST_STAY_OFF_TRACK)("does not flag %s", (title) => {
    expect(looksOnTrack(title, tech)).toBe(false);
  });

  it("flags a software seat the classifier drops", () => {
    expect(classifyTrack("Staff Mobile Engineer", getProfile())).toBeNull();
    expect(looksOnTrack("Staff Mobile Engineer", tech)).toBe(true);
    expect(looksOnTrack("Rust Programmer", tech)).toBe(true);
  });

  it("never flags for a non-tech profile", () => {
    expect(looksOnTrack("Staff Mobile Engineer", finance)).toBe(false);
  });
});

describe("drawSample", () => {
  it("draws n distinct items, or all of them when fewer", () => {
    const items = Array.from({ length: 50 }, (_, i) => i);
    const s = drawSample(items, 20);
    expect(s).toHaveLength(20);
    expect(new Set(s).size).toBe(20);
    expect(drawSample([1, 2], 200)).toHaveLength(2);
    expect(items).toHaveLength(50);
  });

  it("is deterministic for a fixed random source", () => {
    expect(drawSample([1, 2, 3, 4], 2, () => 0)).toEqual(drawSample([1, 2, 3, 4], 2, () => 0));
  });
});

describe("summariseOffTrack and the scoreboard line", () => {
  it("counts every title and keeps distinct examples", () => {
    const s = summariseOffTrack(["Staff Mobile Engineer", "Staff Mobile Engineer", "Account Manager"], tech);
    expect(s).toEqual({ offTrack: 3, looksOnTrack: 2, examples: ["Staff Mobile Engineer"] });
  });

  it("prints a line only when a sweep was measured", () => {
    expect(offTrackScoreboardLine(null)).toBeNull();
    expect(offTrackScoreboardLine({ offTrack: 0, looksOnTrack: 0, examples: [] })).toBeNull();
    expect(offTrackScoreboardLine({ offTrack: 23300, looksOnTrack: 2, examples: ["Staff Mobile Engineer"] })).toBe(
      "Track filter check (latest sweep this week): 2 of 23300 dropped titles look on-track. e.g. Staff Mobile Engineer",
    );
  });
});
