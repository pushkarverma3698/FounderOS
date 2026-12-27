/**
 * T-134: "solutions engineer" and AI / workflow "automation engineer" titles classify to the ai
 * track (the LinkedIn digest matched both); sales engineer, test, QA and industrial automation
 * titles do not. The second profile (Tashi) and the paid sweep queries are unchanged.
 */
import { describe, it, expect } from "vitest";
import { classifyTrack } from "../../../src/tools/jobhunt/tracks.js";
import { getProfile, PUSHKAR_PROFILE } from "../../../src/tools/jobhunt/profile-config.js";
import { WIFE_FINANCE_PROFILE } from "../../../src/tools/jobhunt/profiles/wife-nl-finance.js";

describe("T-134 solutions and automation titles -> ai", () => {
  it.each([
    "Solutions Engineer",
    "Senior Solutions Engineer",
    "Solutions Engineer, Amsterdam",
    "AI Automation Engineer",
    "Workflow Automation Engineer",
    "Senior Workflow Automation Engineer (n8n)",
  ])("%s -> ai", (title) => {
    expect(classifyTrack(title)).toBe("ai");
  });

  it.each([
    "Sales Engineer",
    "Test Automation Engineer",
    "QA Automation Engineer",
    "Industrial Automation Engineer",
    "Automation Engineer, PLC and Robotics",
    "Quality Engineer",
  ])("%s does not classify to ai", (title) => {
    expect(classifyTrack(title)).not.toBe("ai");
  });
});

describe("T-134 boundaries", () => {
  it("adds no paid sweep query: ai track titles are unchanged", () => {
    expect(PUSHKAR_PROFILE.tracks["ai"]?.titles).toEqual([
      "AI Engineer:*", "AI Developer:*", "Machine Learning Engineer:*", "LLM Engineer:*", "MLOps Engineer:*", "GenAI:*",
    ]);
  });

  it("the second profile does not gain the new titles", () => {
    const tashi = getProfile(WIFE_FINANCE_PROFILE.id);
    expect(classifyTrack("Solutions Engineer", tashi)).toBeNull();
    expect(classifyTrack("AI Automation Engineer", tashi)).toBeNull();
    expect(Object.keys(tashi.tracks)).toEqual(Object.keys(WIFE_FINANCE_PROFILE.tracks));
    expect(JSON.stringify(tashi.tracks)).not.toMatch(/solutions? engineer|automation engineer/i);
  });
});
