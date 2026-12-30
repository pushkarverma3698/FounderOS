import { describe, expect, it } from "vitest";
import { answerSourceOf, isTrustedAnswer } from "../../../src/tools/jobhunt/answer-source.js";
import {
  autoSendEnvOn, canAutoSend, challengedHostCount, countChallengedHosts, dailyCapFrom, letterIsRequired,
  POST_CLICK_CHALLENGE_HOST_THRESHOLD, POST_CLICK_CHALLENGE_WINDOW_DAYS, urlHost,
  type AutoSendHistory, type AutoSendLimits, type AutoSendVerdict,
} from "../../../src/tools/jobhunt/auto-send-rules.js";
import type { FilledAnswer, FormPlanSummary, UnansweredQuestion } from "../../../src/tools/jobhunt/form-filled.js";

const NOW = new Date("2026-11-15T12:00:00Z");
const DAY = 86_400_000;
const filled = (label: string, source: FilledAnswer["source"], confidence = 1): FilledAnswer => ({ label, value: "v", fieldType: "text", editable: true, source, confidence });
const ask = (label: string): UnansweredQuestion => ({ selector: "#x", label, kind: "ask", question: label, required: true, fieldType: "text", why: "w" });
function summary(over: Partial<FormPlanSummary> = {}): FormPlanSummary {
  return { filled: 2, total: 2, filledLabels: [], filledAnswers: [filled("Email", "profile"), filled("Resume", "file")], unanswered: [], requiredUnanswered: [], hasCaptcha: false, readyToSubmit: true, ...over };
}
const verdict = (over: Partial<AutoSendVerdict> = {}): AutoSendVerdict => ({ lane: "auto", reason: "ok", summary: summary(), ...over });
const limits = (over: Partial<AutoSendLimits> = {}): AutoSendLimits => ({ envOn: true, runtimeOn: true, dailyCap: 10, now: NOW, ...over });
const history = (over: Partial<AutoSendHistory> = {}): AutoSendHistory => ({ sentToday: 0, recent: [], ...over });
const row = { company: "Acme B.V." };

describe("canAutoSend", () => {
  it("allows a clean auto row with both switches on", () => {
    expect(canAutoSend(row, verdict(), limits(), history())).toEqual({ ok: true });
  });
  it("refuses when the env switch is off", () => {
    expect(canAutoSend(row, verdict(), limits({ envOn: false }), history())).toMatchObject({ ok: false, reason: expect.stringContaining("AUTO_APPLY_SEND") });
  });
  it("refuses when the runtime switch is off", () => {
    expect(canAutoSend(row, verdict(), limits({ runtimeOn: false }), history())).toMatchObject({ ok: false, reason: expect.stringContaining("/autoapply") });
  });
  it.each(["needs_you", "hand_off"] as const)("refuses lane %s", (lane) => {
    expect(canAutoSend(row, verdict({ lane }), limits(), history())).toMatchObject({ ok: false });
  });
  it("refuses with no prepared form", () => {
    expect(canAutoSend(row, { lane: "auto", reason: "x" }, limits(), history())).toMatchObject({ ok: false });
  });
  it("refuses a bot check even on an auto lane", () => {
    expect(canAutoSend(row, verdict({ summary: summary({ hasCaptcha: true }) }), limits(), history())).toMatchObject({ ok: false, reason: expect.stringContaining("bot check") });
  });
  it("refuses any required question unanswered", () => {
    const v = verdict({ summary: summary({ requiredUnanswered: [ask("Favourite colour")] }) });
    expect(canAutoSend(row, v, limits(), history())).toMatchObject({ ok: false, reason: expect.stringContaining("unanswered") });
  });
  it("lets a required cover-letter question through (the send path writes and fact-checks it)", () => {
    const s = summary({ requiredUnanswered: [ask("Cover letter")] });
    expect(canAutoSend(row, verdict({ summary: s }), limits(), history())).toEqual({ ok: true });
    expect(letterIsRequired(s)).toBe(true);
    expect(letterIsRequired(summary())).toBe(false);
  });
  it("refuses an answer with an unknown source", () => {
    const s = summary({ filledAnswers: [filled("Email", "profile"), filled("Why us?", "unknown")] });
    expect(canAutoSend(row, verdict({ summary: s }), limits(), history())).toMatchObject({ ok: false, reason: expect.stringContaining("Why us?") });
  });
  it("refuses an answer with no recorded source", () => {
    const s = summary({ filledAnswers: [{ label: "Email", value: "v", fieldType: "text", editable: true }] });
    expect(canAutoSend(row, verdict({ summary: s }), limits(), history())).toMatchObject({ ok: false });
  });
  it("refuses a low-confidence answer even with a trusted source", () => {
    const s = summary({ filledAnswers: [filled("Notice period", "profile", 0.7)] });
    expect(canAutoSend(row, verdict({ summary: s }), limits(), history())).toMatchObject({ ok: false });
  });
  it("refuses a visa or self-ID answer whose source is not the profile, dossier or approved bank", () => {
    for (const label of ["Do you need visa sponsorship?", "Gender", "Are you legally eligible to work?"]) {
      const s = summary({ filledAnswers: [filled(label, "letter")] });
      expect(canAutoSend(row, verdict({ summary: s }), limits(), history())).toMatchObject({ ok: false });
    }
    const ok = summary({ filledAnswers: [filled("Do you need visa sponsorship?", "profile"), filled("Gender", "policy")] });
    expect(canAutoSend(row, verdict({ summary: ok }), limits(), history())).toEqual({ ok: true });
  });
  it("enforces the daily cap at the boundary", () => {
    expect(canAutoSend(row, verdict(), limits({ dailyCap: 3 }), history({ sentToday: 2 }))).toEqual({ ok: true });
    expect(canAutoSend(row, verdict(), limits({ dailyCap: 3 }), history({ sentToday: 3 }))).toMatchObject({ ok: false, reason: expect.stringContaining("daily cap") });
  });
  it("refuses the same company within 30 days, matching on the normalised name", () => {
    const recent = [{ company: "ACME BV", at: new Date(NOW.getTime() - 29 * DAY) }];
    expect(canAutoSend(row, verdict(), limits(), history({ recent }))).toMatchObject({ ok: false, reason: expect.stringContaining("30 days") });
  });
  it("allows the same company after 30 days and other companies inside it", () => {
    const old = [{ company: "Acme B.V.", at: new Date(NOW.getTime() - 31 * DAY) }];
    const other = [{ company: "Globex", at: new Date(NOW.getTime() - DAY) }];
    expect(canAutoSend(row, verdict(), limits(), history({ recent: old }))).toEqual({ ok: true });
    expect(canAutoSend(row, verdict(), limits(), history({ recent: other }))).toEqual({ ok: true });
  });
  it("keys an aggregator account (Jobgether on Lever) by posting, not by company (T-131)", () => {
    const sent = "https://jobs.lever.co/jobgether/f1cb2819-5bed-4206-95ea-906e514d26f1";
    const next = "https://jobs.lever.co/jobgether/4381b922-6825-49c6-b2a3-879879651167";
    const recent = [{ company: "Jobgether", url: sent, at: new Date(NOW.getTime() - DAY) }];
    expect(canAutoSend({ company: "Jobgether", url: next }, verdict(), limits(), history({ recent }))).toEqual({ ok: true });
    expect(canAutoSend({ company: "Jobgether", url: sent }, verdict(), limits(), history({ recent }))).toMatchObject({ ok: false, reason: expect.stringContaining("posting") });
    // With no posting to key on, the company check still applies.
    expect(canAutoSend({ company: "Jobgether" }, verdict(), limits(), history({ recent }))).toMatchObject({ ok: false, reason: expect.stringContaining("company") });
  });
  it("refuses an empty company name", () => {
    expect(canAutoSend({ company: "  " }, verdict(), limits(), history())).toMatchObject({ ok: false });
  });
});

describe("env switches", () => {
  it("send switch: unset or on is on, anything else (off, junk) is the kill switch", () => {
    expect(autoSendEnvOn({})).toBe(true); // T-72: unset means on
    expect(autoSendEnvOn({ AUTO_APPLY_SEND: "" })).toBe(true);
    expect(autoSendEnvOn({ AUTO_APPLY_SEND: "off" })).toBe(false);
    expect(autoSendEnvOn({ AUTO_APPLY_SEND: "true" })).toBe(false);
    expect(autoSendEnvOn({ AUTO_APPLY_SEND: " ON " })).toBe(true);
  });
  it("cap defaults to 10 and rejects junk", () => {
    expect(dailyCapFrom({})).toBe(10);
    expect(dailyCapFrom({ AUTO_APPLY_DAILY_CAP: "4" })).toBe(4);
    expect(dailyCapFrom({ AUTO_APPLY_DAILY_CAP: "0" })).toBe(10);
    expect(dailyCapFrom({ AUTO_APPLY_DAILY_CAP: "x" })).toBe(10);
  });
});

describe("answerSourceOf", () => {
  it.each([
    ["explicitly answered in candidate question bank", "approved"],
    ['question_bank ("notice")', "approved"],
    ['dossier fact ("x")', "dossier"],
    ['dossier/profile rule (salary)', "dossier"],
    ["profile notice period", "profile"],
    ["matched email field", "profile"],
    ["matched current company field", "profile"],
    ["work_authorization=eu-citizen matched \"Yes\"", "profile"],
    ["answers.self_identification.gender in the candidate profile", "profile"],
    ["voluntary self-identification (gender) declined: no answers.self_identification.gender in the profile", "policy"],
    ["resume/CV upload field", "file"],
    ["matched cover-letter text field", "letter"],
    ["the model guessed", "unknown"],
    ["", "unknown"],
  ])("%s -> %s", (why, expected) => {
    expect(answerSourceOf(why)).toBe(expected);
  });
  it("isTrustedAnswer needs a source and confidence", () => {
    expect(isTrustedAnswer({ label: "Email" })).toBe(false);
    expect(isTrustedAnswer({ label: "Email", source: "profile", confidence: 1 })).toBe(true);
  });
});

describe("filled answers carry their source", () => {
  it("summariseFormPlan records the classed source and confidence of each filled action", async () => {
    const { summariseFormPlan } = await import("../../../src/tools/jobhunt/form-filled.js");
    const s = summariseFormPlan(
      [
        { selector: "#e", label: "Email", kind: "value", value: "x", confidence: 1, why: "matched email field" },
        { selector: "#g", label: "Guess", kind: "value", value: "x", confidence: 0.4, why: "model suggestion" },
      ],
      [],
    );
    expect(s.filledAnswers.map((a) => [a.source, a.confidence])).toEqual([["profile", 1], ["unknown", 0.4]]);
  });
});

describe("canAutoSend: same employer posting, different company spelling (T-85)", () => {
  const url = "https://jobs.lever.co/acme/123";
  const r = { company: "Acme B.V.", url };
  const prior = (over: { company?: string; url?: string; ageDays?: number } = {}) => [
    { company: over.company ?? "Acme", url: over.url ?? url, at: new Date(NOW.getTime() - (over.ageDays ?? 3) * DAY) },
  ];
  it("refuses the same posting under another company spelling", () => {
    const other = { company: "Totally Different Name", url };
    expect(canAutoSend(other, verdict(), limits(), history({ recent: prior() }))).toMatchObject({ ok: false, reason: expect.stringContaining("already applied to this posting") });
  });
  it("normalises query, fragment, trailing slash and host case", () => {
    const messy = { company: "Other Name", url: "https://JOBS.Lever.co/acme/123/?utm_source=x&ref=y#apply" };
    expect(canAutoSend(messy, verdict(), limits(), history({ recent: prior() }))).toMatchObject({ ok: false, reason: expect.stringContaining("already applied to this posting") });
  });
  it("a different posting URL is allowed", () => {
    const other = { company: "Other Name", url: "https://jobs.lever.co/acme/999" };
    expect(canAutoSend(other, verdict(), limits(), history({ recent: prior() }))).toEqual({ ok: true });
  });
  it("a posting older than the cooldown is allowed", () => {
    expect(canAutoSend({ company: "Other Name", url }, verdict(), limits(), history({ recent: prior({ ageDays: 31 }) }))).toEqual({ ok: true });
  });
  it("history entries without a url never match", () => {
    expect(canAutoSend({ company: "Other Name", url }, verdict(), limits(), history({ recent: [{ company: "Acme", at: new Date(NOW.getTime() - DAY) }] }))).toEqual({ ok: true });
  });
  it("a row with no url is not blocked by the url guard", () => {
    expect(canAutoSend({ company: "Other Name" }, verdict(), limits(), history({ recent: prior() }))).toEqual({ ok: true });
    expect(canAutoSend({ company: "Other Name", url: null }, verdict(), limits(), history({ recent: prior() }))).toEqual({ ok: true });
  });
  it("the company cooldown still applies", () => {
    expect(canAutoSend(r, verdict(), limits(), history({ recent: prior({ url: "https://x.example/1" }) }))).toMatchObject({ ok: false, reason: expect.stringContaining("30 days") });
  });
});

describe("T-153: post-click challenge host circuit breaker", () => {
  const challenge = "Clicked submit; no confirmation. A bot check challenge appeared after the click, so it most likely was not sent.";

  it("extracts lowercased http(s) hostname without trailing dot", () => {
    expect(urlHost("https://JOBS.Lever.co./acme/1?x=1")).toBe("jobs.lever.co");
    expect(urlHost("http://foo.recruitee.com/o/bar")).toBe("foo.recruitee.com");
    expect(urlHost("javascript:alert(1)")).toBeNull();
    expect(urlHost("")).toBeNull();
    expect(urlHost(undefined)).toBeNull();
  });

  it("counts only post-click challenges inside the 7-day window per host", () => {
    const counts = countChallengedHosts(
      [
        { url: "https://jobs.lever.co/a/1", detail: challenge, at: new Date(NOW.getTime() - DAY) },
        { url: "https://JOBS.LEVER.CO/b/2", detail: challenge, at: new Date(NOW.getTime() - 6 * DAY) },
        { url: "https://jobs.lever.co/c/3", detail: challenge, at: new Date(NOW.getTime() - 8 * DAY) },
        { url: "https://acme.recruitee.com/o/1", detail: challenge, at: new Date(NOW.getTime() - DAY) },
        { url: "https://acme.recruitee.com/o/2", detail: "no confirmation banner", at: new Date(NOW.getTime() - DAY) },
        { url: null, detail: challenge, at: new Date(NOW.getTime() - DAY) },
      ],
      NOW,
    );
    expect(POST_CLICK_CHALLENGE_HOST_THRESHOLD).toBe(2);
    expect(POST_CLICK_CHALLENGE_WINDOW_DAYS).toBe(7);
    expect(counts).toEqual({ "jobs.lever.co": 2, "acme.recruitee.com": 1 });
  });

  it("allows a host with 1 post-click challenge and refuses a host with 2+", () => {
    const h = history({ challengedHosts: { "jobs.lever.co": 2, "acme.recruitee.com": 1 } });
    expect(challengedHostCount("https://jobs.lever.co/new/1", h)).toEqual({ host: "jobs.lever.co", count: 2 });
    expect(challengedHostCount("https://acme.recruitee.com/o/new", h)).toBeNull();
    expect(canAutoSend({ company: "New Co", url: "https://acme.recruitee.com/o/new" }, verdict(), limits(), h)).toEqual({ ok: true });
    expect(canAutoSend({ company: "New Co", url: "https://jobs.lever.co/new/1" }, verdict(), limits(), h)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("jobs.lever.co"),
    });
    expect(canAutoSend({ company: "New Co", url: "https://jobs.lever.co/new/1" }, verdict(), limits(), h)).toMatchObject({
      ok: false,
      reason: expect.stringContaining("Bot check appeared after Submit"),
    });
  });
});
