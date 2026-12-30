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
    expect(text).toContain("target 35–40 confirmed/day");
    expect(text).toContain("Caught 4 → routed within 2h 1 → filled 2 → tried 6 → confirmed 5");
    expect(text).toContain("Tried by: VPS 3, after your click 2, by hand 1");
    expect(text).toContain("Tried, not confirmed: 1");
    expect(text).toContain("Codes: 1 auto-read, 1 typed by you");
    expect(text).toContain("2 × failed: captcha");
    expect(text).toContain("Waiting: needs you 2, hand-off 1");
  });
  it("leads with the confirmed number and never calls an unconfirmed click sent (T-156)", () => {
    const zero = countScoreboard({ ...input, submitted: [], results: [] });
    const head = formatScoreboard("Pushkar", zero)[0]!.split("\n")[0]!;
    expect(head).toBe("<b>Scoreboard (Pushkar): 0 confirmed, target 35–40 confirmed/day</b>");
    const text = formatScoreboard("Pushkar", zero).join("\n");
    expect(text).toContain("Tried, not confirmed: 3");
    expect(text).not.toMatch(/\bsent\b/);
    expect(text).not.toContain("6 sent");
    expect(formatScoreboard("", countScoreboard({ ...input, attempts: 0, submitted: [{ via: "auto" }], results: [] })).join("\n")).not.toContain("Tried, not confirmed");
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

describe("filled to sent breakdown (T-110)", () => {
  const filledLost: ScoreboardInput = {
    caught: [
      { created_at: t("2026-12-14T08:00:00Z"), apply_lane: "needs_you", apply_lane_at: t("2026-12-14T09:00:00Z"), apply_lane_reason: "10 required question(s) unanswered" },
      { created_at: t("2026-12-14T08:00:00Z"), apply_lane: "needs_you", apply_lane_at: t("2026-12-14T09:00:00Z"), apply_lane_reason: "Greenhouse emails a confirmation code" },
      { created_at: t("2026-12-14T08:00:00Z"), apply_lane: "auto", apply_lane_at: t("2026-12-14T09:00:00Z"), apply_lane_reason: "5 of 5 fields filled; not auto-sent: already applied to this company within 30 days" },
      { created_at: t("2026-12-14T08:00:00Z"), apply_lane: "auto", apply_lane_at: t("2026-12-14T09:00:00Z"), apply_lane_reason: "5 of 5 fields filled; not auto-sent: /autoapply is off for this profile" },
      { created_at: t("2026-12-14T08:00:00Z"), apply_lane: "auto", apply_lane_at: t("2026-12-14T09:00:00Z"), apply_lane_reason: "5 of 5 fields filled; not auto-sent: already applied to this company within 30 days" },
      { created_at: t("2026-12-14T08:00:00Z"), apply_lane: "auto", apply_lane_at: t("2026-12-14T09:00:00Z"), apply_lane_reason: "auto-sent: confirmed" },
      // Non-auto rows never appear in notAutoSent even if their reason text mentions the marker.
      { created_at: t("2026-12-14T08:00:00Z"), apply_lane: "hand_off", apply_lane_at: t("2026-12-14T09:00:00Z"), apply_lane_reason: "Bot check; not auto-sent: captcha" },
      { created_at: t("2026-12-14T08:00:00Z"), apply_lane: null, apply_lane_at: null, apply_lane_reason: null },
    ],
    waitingLanes: ["needs_you", "needs_you", "hand_off"],
    attempts: 1,
    submitted: [{ via: "auto" }],
    results: [],
  };

  it("splits filled by auto vs needs_you and groups not auto-sent reasons biggest first", () => {
    const s = countScoreboard(filledLost);
    expect(s.filled).toBe(6);
    expect(s.filledBy).toEqual({ auto: 4, needsYou: 2 });
    expect(s.notAutoSent).toEqual([
      { reason: "already applied to this company within 30 days", count: 2 },
      { reason: "/autoapply is off for this profile", count: 1 },
    ]);
  });

  it("prints the filled breakdown and each not auto-sent reason, escaped", () => {
    const text = formatScoreboard("Pushkar", countScoreboard(filledLost)).join("\n");
    expect(text).toContain("Filled: 4 auto, 2 needs you");
    expect(text).toContain("Not auto-sent: 3");
    expect(text).toContain("• 2 × already applied to this company within 30 days");
    expect(text).toContain("• 1 × /autoapply is off for this profile");
    const withHtml = countScoreboard({
      ...filledLost,
      caught: [{ created_at: t("2026-12-14T08:00:00Z"), apply_lane: "auto", apply_lane_at: t("2026-12-14T09:00:00Z"), apply_lane_reason: "x; not auto-sent: <bad> & reason" }],
    });
    expect(formatScoreboard("Pushkar", withHtml).join("\n")).toContain("• 1 × &lt;bad&gt; &amp; reason");
  });

  it("omits both lines when nothing was filled, and omits Not auto-sent when no auto row was refused", () => {
    const empty = formatScoreboard("Pushkar", countScoreboard({ caught: [], waitingLanes: [], attempts: 0, submitted: [], results: [] })).join("\n");
    expect(empty).not.toContain("Filled:");
    expect(empty).not.toContain("Not auto-sent:");
    const clean = formatScoreboard("Pushkar", countScoreboard(input)).join("\n");
    expect(clean).toContain("Filled: 1 auto, 1 needs you");
    expect(clean).not.toContain("Not auto-sent:");
  });

  it("normalizes blank reasons after the marker to unknown and caps long reasons", () => {
    const long = "a".repeat(120);
    const s = countScoreboard({
      caught: [
        { created_at: t("2026-12-14T08:00:00Z"), apply_lane: "auto", apply_lane_at: t("2026-12-14T09:00:00Z"), apply_lane_reason: "ok; not auto-sent:   " },
        { created_at: t("2026-12-14T08:00:00Z"), apply_lane: "auto", apply_lane_at: t("2026-12-14T09:00:00Z"), apply_lane_reason: `ok; not auto-sent: ${long}` },
      ],
      waitingLanes: [],
      attempts: 0,
      submitted: [],
      results: [],
    });
    expect(s.notAutoSent.find((r) => r.reason === "unknown")?.count).toBe(1);
    expect(s.notAutoSent.find((r) => r.reason.endsWith("…"))?.reason.length).toBe(80);
  });

  it("splits long not auto-sent lists across messages without dropping any reason", () => {
    const many = {
      ...countScoreboard(filledLost),
      notAutoSent: Array.from({ length: 40 }, (_, n) => ({ reason: `refusal reason ${n}`, count: 1 })),
    };
    const parts = formatScoreboard("Pushkar", many, 300);
    expect(parts.length).toBeGreaterThan(1);
    expect(parts.every((p) => p.length <= 300)).toBe(true);
    expect(parts.join("\n")).toContain("refusal reason 39");
  });

  it("is not empty when caught auto rows were refused before send so the evening batch prints the breakdown", () => {
    const refusedOnly = countScoreboard({
      caught: [
        { created_at: t("2026-12-14T08:00:00Z"), apply_lane: "auto", apply_lane_at: t("2026-12-14T09:00:00Z"), apply_lane_reason: "5 of 5 fields filled; not auto-sent: already applied to this company within 30 days" },
      ],
      waitingLanes: [],
      attempts: 0,
      submitted: [],
      results: [],
    });
    expect(refusedOnly.notAutoSent).toHaveLength(1);
    expect(isEmptyScoreboard(refusedOnly)).toBe(false);
  });

  it("counts refusals and pre-send crashes from routedAutoToday even when the row was created on an earlier day", () => {
    const crossDay = countScoreboard({
      caught: [],
      routedAutoToday: [
        { apply_lane: "auto", apply_lane_reason: "5 of 5 fields filled; not auto-sent: already applied to this company within 30 days" },
        { apply_lane: "auto", apply_lane_reason: "5 of 5 fields filled; auto-send failed: db down" },
        { apply_lane: "auto", apply_lane_reason: "5 of 5 fields filled; auto-send failed:   " },
        // hand_off failures already report under Failed via job_auto_send_result and must not be double-counted here.
        { apply_lane: "hand_off", apply_lane_reason: "auto-send failed: Timeout 10000ms exceeded" },
      ],
      waitingLanes: [],
      attempts: 0,
      submitted: [],
      results: [],
    });
    expect(crossDay.notAutoSent).toEqual([
      { reason: "already applied to this company within 30 days", count: 1 },
      { reason: "auto-send failed: db down", count: 1 },
      { reason: "auto-send failed: unknown", count: 1 },
    ]);
    expect(isEmptyScoreboard(crossDay)).toBe(false);
    const text = formatScoreboard("Pushkar", crossDay).join("\n");
    expect(text).toContain("Not auto-sent: 3");
    expect(text).toContain("• 1 × auto-send failed: db down");
  });

  it("uses routedAutoToday when provided (even when empty) instead of falling back to caught", () => {
    const s = countScoreboard({
      caught: [
        { created_at: t("2026-12-14T08:00:00Z"), apply_lane: "auto", apply_lane_at: t("2026-12-14T09:00:00Z"), apply_lane_reason: "ok; not auto-sent: stale" },
      ],
      routedAutoToday: [],
      waitingLanes: [],
      attempts: 0,
      submitted: [],
      results: [],
    });
    expect(s.notAutoSent).toEqual([]);
    expect(isEmptyScoreboard(s)).toBe(true);
  });
});
