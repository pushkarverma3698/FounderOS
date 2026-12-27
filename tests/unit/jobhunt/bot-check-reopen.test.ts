/**
 * T-103: pre-flag hCaptcha / reCAPTCHA Enterprise hand_off rows are re-opened exactly once, never a row the
 * Mac/Claude lane touched, and the auto-send cooldown counts what the Mac already sent.
 */
import { describe, expect, it, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";
import { RECHECKED_MARK, isShadowCandidate, type BotCheckReopen, type LaneCandidateRow } from "../../../src/tools/jobhunt/apply-lane.js";

const state: { where: SQL[]; results: unknown[][] } = { where: [], results: [] };
vi.mock("../../../src/db/client.js", () => {
  const chain: Record<string, unknown> = {};
  let last: unknown[] = [];
  chain["select"] = () => chain;
  chain["from"] = () => chain;
  chain["where"] = (w: SQL) => {
    state.where.push(w);
    last = state.results.shift() ?? [];
    return chain;
  };
  chain["orderBy"] = () => chain;
  chain["limit"] = async () => last;
  chain["then"] = (res: (v: unknown[]) => unknown) => res(last);
  return { getDb: () => chain };
});
const { listLaneCandidates } = await import("../../../src/db/job-apply-lane-queries.js");
const { loadAutoSendHistory } = await import("../../../src/db/job-auto-send-queries.js");

const NOW = new Date("2026-12-26T12:00:00Z");
const hoursAgo = (h: number): Date => new Date(NOW.getTime() - h * 3_600_000);
const SCOPE: BotCheckReopen = { hcaptcha: true, recaptcha: true };
const PASS = JSON.stringify([{ gate: "Sponsor", status: "pass", evidence: "x" }]);
const stuck = (over: Partial<LaneCandidateRow> = {}): LaneCandidateRow => ({
  gate_json: PASS, created_at: hoursAgo(80), applied_at: null, skipped_at: null, liveness: "unknown",
  url: "https://jobs.lever.co/acme/1", apply_lane_at: hoursAgo(60), apply_lane: "hand_off",
  apply_lane_reason: "Bot check on the form (hCaptcha); a person has to solve it", mac_result: null, mac_lease_until: null, mac_attempts: 0, ...over,
});

describe("bot-check reopen", () => {
  it("reopens a bot-check hand_off row with no Mac history past the window, once", () => {
    expect(isShadowCandidate(stuck(), NOW, false, SCOPE)).toBe(true);
    expect(isShadowCandidate(stuck({ apply_lane_reason: "Bot check on the form (reCAPTCHA Enterprise); x" }), NOW, false, SCOPE)).toBe(true);
    expect(isShadowCandidate(stuck(), NOW)).toBe(false); // flag off
    expect(isShadowCandidate(stuck({ apply_lane_reason: `Bot check on the form (hCaptcha); x; ${RECHECKED_MARK}` }), NOW, false, SCOPE)).toBe(false);
  });
  it("never reopens a row the Mac lane submitted, left unconfirmed, leased or attempted", () => {
    expect(isShadowCandidate(stuck({ mac_result: "submitted" }), NOW, false, SCOPE)).toBe(false);
    expect(isShadowCandidate(stuck({ mac_result: "unconfirmed: clicked Submit" }), NOW, false, SCOPE)).toBe(false);
    expect(isShadowCandidate(stuck({ mac_lease_until: new Date(NOW.getTime() + 60_000) }), NOW, false, SCOPE)).toBe(false);
    expect(isShadowCandidate(stuck({ mac_attempts: 1 }), NOW, false, SCOPE)).toBe(false);
  });
  it("leaves rows inside the Mac window, other bot checks and other lanes alone", () => {
    expect(isShadowCandidate(stuck({ apply_lane_at: hoursAgo(30) }), NOW, false, SCOPE)).toBe(false);
    expect(isShadowCandidate(stuck({ apply_lane_reason: "Bot check on the form (DataDome captcha); x" }), NOW, false, SCOPE)).toBe(false);
    expect(isShadowCandidate(stuck({ apply_lane: "needs_you" }), NOW, false, SCOPE)).toBe(false);
    expect(isShadowCandidate(stuck({ applied_at: hoursAgo(1) }), NOW, false, SCOPE)).toBe(false);
  });
  it("the SQL filter carries the same Mac exclusions only with the flag on", async () => {
    const sqlOf = async (on: boolean) => {
      await listLaneCandidates("p", NOW, false, on ? SCOPE : false);
      return new PgDialect().sqlToQuery(state.where.pop() as SQL);
    };
    const off = await sqlOf(false);
    expect(off.sql).not.toContain("mac_result");
    const on = await sqlOf(true);
    expect(on.sql).toContain('"mac_result" is null');
    expect(on.sql).toContain('"mac_attempts"');
    expect(on.sql).toContain('"mac_lease_until"');
    expect(on.params).toContain("hand_off");
    expect(on.params).toContain(`%${RECHECKED_MARK}%`);
    expect(on.params.some((p) => p instanceof Date)).toBe(false);
  });
});

describe("auto-send cooldown history", () => {
  it("counts a Mac-submitted row (applied_at null) and a Mac unconfirmed row as recent", async () => {
    const at = hoursAgo(5);
    state.results = [
      [], // applied rows
      [
        { company: "Acme", url: "https://jobs.lever.co/acme/1", at },
        { company: "Beta", url: null, at },
      ], // Mac submitted / unconfirmed rows
      [], // VPS attempts
    ];
    state.where = [];
    const h = await loadAutoSendHistory("p", NOW);
    expect(h.recent.map((r) => r.company).sort()).toEqual(["Acme", "Beta"]);
    const q = new PgDialect().sqlToQuery(state.where[1] as SQL);
    expect(q.sql).toContain('"mac_result_at"');
    expect(q.sql).toContain('"mac_result" like');
    expect(q.params).toContain("unconfirmed:%");
    expect(q.params).toContain("submitted");
  });
});

describe("shadow pass on a reopened row", () => {
  const stuckRow = (over: Record<string, unknown> = {}) => ({
    id: "r1", company: "Acme", title: "Controller", url: "https://jobs.lever.co/acme/1", track: "", gate_json: PASS,
    created_at: hoursAgo(80), applied_at: null, skipped_at: null, liveness: "unknown", apply_lane_at: hoursAgo(60), apply_lane: "hand_off",
    apply_lane_reason: "Bot check on the form (hCaptcha); a person has to solve it", mac_result: null, mac_lease_until: null, mac_attempts: 0, ...over,
  });
  const summary = {
    filled: 1, total: 1, filledLabels: ["Email"], unanswered: [], requiredUnanswered: [], hasCaptcha: true, captchaVendor: "hCaptcha", readyToSubmit: false,
    filledAnswers: [{ label: "Email", value: "v", fieldType: "text", editable: true, source: "profile", confidence: 1 }],
  };
  async function run(row: Record<string, unknown>, sendResult: { kind: "sent" | "failed"; detail: string } = { kind: "failed", detail: "x" }, sum: object = summary) {
    const { runShadowApply } = await import("../../../src/tools/jobhunt/shadow-apply.js");
    const record = vi.fn(async () => undefined);
    const send = vi.fn(async () => sendResult);
    const candidates = vi.fn(async (..._a: unknown[]) => [row]);
    const deps = {
      now: () => NOW,
      profiles: () => [{ id: "p1", candidateName: "p1" }],
      loadProfile: async () => ({ first_name: "A", last_name: "B", email: "a@b.c", phone: "1" }),
      loadDossier: async () => undefined,
      resumeFor: async () => undefined,
      candidates, claim: async () => true, record,
      prepare: async (url: string) => ({ ok: true as const, platform: "lever" as const, targetUrl: url, summary: sum, screenshotPng: Buffer.alloc(0) }),
      send: async () => undefined,
      autoSend: { runtimeOn: async () => true, history: async () => ({ sentToday: 0, recent: [] }), send },
    };
    await runShadowApply(deps as never, { JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA: "1"});
    return { record, send, candidates };
  }
  const reasons = (record: ReturnType<typeof vi.fn>) => record.mock.calls.map((c) => (c[1] as { reason: string }).reason);

  it("passes the reopen scope to the candidate query and writes the once-only mark on the new hand_off", async () => {
    const t = await run(stuckRow());
    expect(t.candidates.mock.calls[0]?.[3]).toMatchObject({ hcaptcha: true, recaptcha: false });
    expect(reasons(t.record)).toHaveLength(1);
    expect(reasons(t.record)[0]).toContain(RECHECKED_MARK);
  });
  it("keeps the mark when the auto-send fails and the row falls back to hand_off", async () => {
    const t = await run(stuckRow(), { kind: "failed", detail: "hCaptcha challenge appeared after Submit" });
    const all = reasons(t.record);
    expect(all.length).toBeGreaterThan(0);
    for (const r of all.filter((x) => /hand_off|hCaptcha|failed/i.test(x))) expect(r).toContain(RECHECKED_MARK);
  });
  it("never auto-sends a row the Mac lane touched", async () => {
    const t = await run(stuckRow({ mac_result: "submitted" }));
    expect(t.send).not.toHaveBeenCalled();
    // A fresh no-lane row the Mac holds a lease on reaches the send path; the guard in maybeAutoSend stops it.
    const fresh = await run(stuckRow({ apply_lane: null, apply_lane_at: null, apply_lane_reason: null, mac_lease_until: new Date(NOW.getTime() + 60_000) }), { kind: "sent", detail: "confirmed" }, { ...summary, hasCaptcha: false, captchaVendor: undefined, readyToSubmit: true });
    expect(fresh.record).toHaveBeenCalled();
    expect(fresh.send).not.toHaveBeenCalled();
  });
});
