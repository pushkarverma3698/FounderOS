import { describe, expect, it } from "vitest";
import { countScoreboard, dayWindow, formatScoreboard, isEmptyScoreboard, type ScoreboardInput } from "../../../src/tools/jobhunt/apply-scoreboard.js";

const t = (iso: string) => new Date(iso);
const input: ScoreboardInput = {
  caught: [
    { created_at: t("2026-11-15T08:00:00Z"), apply_lane: "auto", apply_lane_at: t("2026-11-15T09:00:00Z") },
    { created_at: t("2026-11-15T08:00:00Z"), apply_lane: "needs_you", apply_lane_at: t("2026-11-15T11:00:00Z") },
    { created_at: t("2026-11-15T08:00:00Z"), apply_lane: null, apply_lane_at: null },
    // hand_off is routed from the URL alone: no form was filled, so it must not count as filled.
    { created_at: t("2026-11-15T08:00:00Z"), apply_lane: "hand_off", apply_lane_at: t("2026-11-15T13:00:00Z") },
  ],
  waitingLanes: ["needs_you", "needs_you", "hand_off", null],
  attempts: 3,
  submitted: [{ via: "auto" }, { via: "auto" }, { via: "telegram", codeVia: "email-autoread" }, { via: "miniapp", codeVia: "typed" }, { via: "by-hand" }],
  results: [
    { result: "confirmed", detail: "" },
    { result: "failed", detail: "captcha" },
    { result: "failed", detail: "captcha" },
    { result: "unconfirmed", detail: "no proof page" },
  ],
};

describe("countScoreboard", () => {
  const s = countScoreboard(input);
  it("counts the funnel", () => {
    expect(s).toMatchObject({ caught: 4, routedWithin2h: 1, filled: 2, confirmed: 5, clicks: 2 });
  });
  it("splits sent by sender", () => {
    expect(s.sent).toBe(6);
    expect(s.sentBy).toEqual({ vps: 3, afterClick: 2, byHand: 1 });
  });
  it("groups failures by reason with counts, biggest first, confirmed excluded", () => {
    expect(s.failed).toEqual([{ reason: "failed: captcha", count: 2 }, { reason: "unconfirmed: no proof page", count: 1 }]);
  });
  it("counts emailed codes read automatically vs typed by the founder", () => {
    expect(s.codes).toEqual({ auto: 1, typed: 1 });
    const none = countScoreboard({ ...input, submitted: [{ via: "auto" }] });
    expect(none.codes).toEqual({ auto: 0, typed: 0 });
    expect(formatScoreboard("", none).join("\n")).not.toContain("Codes:");
  });
  it("counts waiting by lane", () => {
    expect(s.waiting).toEqual({ needsYou: 2, handOff: 1 });
  });
  it("a day with nothing sent is empty even when roles wait (the digest lists those), but not when a send failed (T-32)", () => {
    const quiet = { ...input, attempts: 0, submitted: [], results: [] };
    expect(isEmptyScoreboard(countScoreboard(quiet))).toBe(true);
    expect(isEmptyScoreboard(countScoreboard({ ...quiet, results: [{ result: "failed", detail: "captcha" }] }))).toBe(false);
  });
  it("counts aggregator rows that reached an employer form, and how many of those were filled (T-35)", () => {
    expect(s.aggregator).toEqual({ reachedForm: 0, filled: 0, dropped: 0 });
    const a = countScoreboard({ ...input, aggregatorLanes: ["auto", "needs_you", "hand_off", null] });
    expect(a.aggregator).toEqual({ reachedForm: 4, filled: 2, dropped: 0 });
    expect(formatScoreboard("", a).join("\n")).toContain("Aggregator rows that reached an employer form: 4 (2 filled)");
    expect(formatScoreboard("", s).join("\n")).not.toContain("Aggregator rows");
  });
  it("a self-reported 'I applied' is not a confirmed send: counted and printed on its own (T-43)", () => {
    const own = countScoreboard({ ...input, submitted: [...input.submitted, { via: "self-reported" }, { via: "self-reported" }] });
    expect(own.confirmed).toBe(5);
    expect(own.selfReported).toBe(2);
    expect(formatScoreboard("", own).join("\n")).toContain("You marked applied yourself: 2");
    expect(formatScoreboard("", s).join("\n")).not.toContain("marked applied yourself");
    const quiet = { ...input, attempts: 0, submitted: [{ via: "self-reported" }], results: [] };
    expect(isEmptyScoreboard(countScoreboard(quiet))).toBe(false);
  });
  it("a quiet day with resolved aggregator rows still prints the board (T-35)", () => {
    const quiet = { ...input, attempts: 0, submitted: [], results: [] };
    expect(isEmptyScoreboard(countScoreboard({ ...quiet, aggregatorLanes: ["hand_off"] }))).toBe(false);
  });
  it("counts tailoring failures by reason and dropped aggregator rows, and a day with only those still prints (T-42)", () => {
    const quiet = { ...input, attempts: 0, submitted: [], results: [] };
    const t42 = countScoreboard({ ...quiet, tailorFailures: ["pdf parse", "no usable description", "pdf parse"], aggregatorDropped: 2 });
    expect(t42.tailorFailed).toEqual([{ reason: "pdf parse", count: 2 }, { reason: "no usable description", count: 1 }]);
    expect(t42.aggregator.dropped).toBe(2);
    expect(isEmptyScoreboard(t42)).toBe(false);
    const text = formatScoreboard("", t42).join("\n");
    expect(text).toContain("CV tailoring failed: 3 (2 × pdf parse; 1 × no usable description)");
    expect(text).toContain("Aggregator rows left out (no employer link): 2");
    expect(formatScoreboard("", s).join("\n")).not.toContain("tailoring failed");
  });
  it("is empty only when nothing happened", () => {
    expect(isEmptyScoreboard(countScoreboard({ caught: [], waitingLanes: [], attempts: 0, submitted: [], results: [] }))).toBe(true);
    expect(isEmptyScoreboard(s)).toBe(false);
  });
});

describe("formatScoreboard", () => {
  const s = countScoreboard(input);
  it("shows the target, every count and each failure reason", () => {
    const text = formatScoreboard("Pushkar", s).join("\n");
    expect(text).toContain("target 35–40 sent/day");
    expect(text).toContain("Caught 4 → routed within 2h 1 → filled 2 → sent 6 → confirmed 5");
    expect(text).toContain("VPS 3, after your click 2, by hand 1");
    expect(text).toContain("Codes: 1 auto-read, 1 typed by you");
    expect(text).toContain("2 × failed: captcha");
    expect(text).toContain("Waiting: needs you 2, hand-off 1");
  });
  it("splits rather than drops a row when too long", () => {
    const many = { ...s, failed: Array.from({ length: 60 }, (_, n) => ({ reason: `reason number ${n}`, count: 1 })) };
    const parts = formatScoreboard("", many, 300);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((p) => p.length <= 300)).toBe(true);
    expect(parts.join("\n")).toContain("reason number 59");
  });
});

describe("dayWindow", () => {
  it("uses the Amsterdam day (UTC+1 in November)", () => {
    const w = dayWindow(t("2026-11-15T23:30:00Z"), "Europe/Amsterdam");
    expect(w.start.toISOString()).toBe("2026-11-15T23:00:00.000Z");
    expect(w.end.toISOString()).toBe("2026-11-16T23:00:00.000Z");
  });
});

describe("track filter check line (T-63)", () => {
  it("prints the newest check, and nothing when none was measured", () => {
    const withCheck = formatScoreboard("", countScoreboard({ ...input, offTrackCheck: { offTrack: 23300, looksOnTrack: 2, examples: ["Staff Mobile Engineer"] } })).join("\n");
    expect(withCheck).toContain("Track filter check (latest sweep this week): 2 of 23300 dropped titles look on-track.");
    expect(formatScoreboard("", countScoreboard(input)).join("\n")).not.toContain("Track filter check");
  });
});

describe("tailoring line (T-53)", () => {
  it("shows tailored and failed counts per day and the LLM cost read from the ledger", () => {
    const s = countScoreboard({ ...input, tailoredCount: 7, tailorFailures: ["chain exhausted"], tailorCostUsd: 0 });
    expect(s.tailored).toBe(7);
    expect(s.tailorCostUsd).toBe(0);
    expect(formatScoreboard("", s).join("\n")).toContain("CV tailoring: 7 tailored, 1 failed, LLM cost $0.00");
  });
  it("prints no line when nothing was tailored or failed and no cost was measured", () => {
    expect(formatScoreboard("", countScoreboard(input)).join("\n")).not.toContain("CV tailoring:");
  });
});
