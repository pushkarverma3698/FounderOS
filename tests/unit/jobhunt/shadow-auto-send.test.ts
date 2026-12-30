import { describe, expect, it, vi } from "vitest";
import type { ApplyProfile } from "../../../src/tools/jobhunt/apply-profile.js";
import type { JobSearchProfile } from "../../../src/tools/jobhunt/profile-config.js";
import type { FormPlanSummary } from "../../../src/tools/jobhunt/form-filled.js";
import { runShadowApply, type ShadowDeps, type ShadowRow } from "../../../src/tools/jobhunt/shadow-apply.js";
import { CHALLENGE_EVIDENCE, POST_CLICK_CHALLENGE_REASON } from "../../../src/tools/jobhunt/held-submit.js";
import { LOCK_BUSY_SKIP_DETAIL } from "../../../src/tools/jobhunt/shadow-apply-report.js";

vi.mock("../../../src/infra/logger.js", () => ({
  logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const NOW = new Date("2026-11-15T12:00:00Z");
const PASS = JSON.stringify([{ gate: "Sponsor", status: "pass", evidence: "x" }]);
const mk = (id: string, company = `Co ${id}`): ShadowRow => ({
  id, company, title: "Engineer", url: "https://jobs.lever.co/x/1", track: "", gate_json: PASS,
  created_at: new Date(NOW.getTime() - 3_600_000), applied_at: null, skipped_at: null, liveness: "unknown", apply_lane_at: null,
});
const clean: FormPlanSummary = {
  filled: 1, total: 1, filledLabels: ["Email"], unanswered: [], requiredUnanswered: [], hasCaptcha: false, readyToSubmit: true,
  filledAnswers: [{ label: "Email", value: "v", fieldType: "text", editable: true, source: "profile", confidence: 1 }],
};
const letterForm: FormPlanSummary = {
  ...clean,
  requiredUnanswered: [{ selector: "#c", label: "Cover letter", kind: "ask", question: "Cover letter", required: true, fieldType: "textarea", why: "w" }],
  unanswered: [{ selector: "#c", label: "Cover letter", kind: "ask", question: "Cover letter", required: true, fieldType: "textarea", why: "w" }],
};

function setup(rows: ShadowRow[], summary: FormPlanSummary, over: Partial<NonNullable<ShadowDeps["autoSend"]>> = {}) {
  const send = vi.fn(async () => ({ kind: "sent" as const, detail: "confirmed" }));
  const runtimeOn = vi.fn(async () => true);
  const history = vi.fn(async () => ({ sentToday: 0, recent: [] }));
  const record = vi.fn(async () => undefined);
  const prepare = vi.fn(async (url: string) => ({ ok: true as const, platform: "lever" as const, targetUrl: url, summary, screenshotPng: Buffer.alloc(0) }));
  const d: ShadowDeps = {
    now: () => NOW,
    profiles: () => [{ id: "p1", candidateName: "p1" } as JobSearchProfile],
    loadProfile: async () => ({ first_name: "A", last_name: "B", email: "a@b.c", phone: "1" }) as ApplyProfile,
    loadDossier: async () => undefined,
    resumeFor: async () => undefined,
    candidates: async () => rows,
    claim: async () => true,
    record,
    prepare,
    send: vi.fn(async () => undefined),
    autoSend: { runtimeOn, history, send, ...over },
  };
  return { d, send, runtimeOn, history, record };
}

describe("shadow pass auto-send hand-off", () => {
  it("T-72: with AUTO_APPLY_SEND unset it sends (default on)", async () => {
    const t = setup([mk("a")], clean);
    await runShadowApply(t.d, {});
    expect(t.send).toHaveBeenCalledTimes(1);
  });
  it("T-72: the default daily cap is 10", async () => {
    let sent = 0;
    const rows = Array.from({ length: 12 }, (_, i) => mk(`r${i}`, `Co${i}`));
    const t = setup(rows, clean, {
      history: vi.fn(async () => ({ sentToday: sent, recent: [] })),
      send: vi.fn(async () => { sent += 1; return { kind: "sent" as const, detail: "confirmed" }; }),
    });
    await runShadowApply(t.d, { AUTO_APPLY_PREPARE_PER_RUN: "20" });
    expect(sent).toBe(10);
  });
  it("sends nothing when the env switch is off, and does not even read the runtime switch", async () => {
    const t = setup([mk("a")], clean);
    await runShadowApply(t.d, { AUTO_APPLY_SEND: "off" });
    expect(t.send).not.toHaveBeenCalled();
    expect(t.runtimeOn).not.toHaveBeenCalled();
  });
  it("sends nothing when the env is on but the runtime switch is off", async () => {
    const t = setup([mk("a")], clean, { runtimeOn: vi.fn(async () => false) });
    const out = await runShadowApply(t.d, { AUTO_APPLY_SEND: "on" });
    expect(t.send).not.toHaveBeenCalled();
    expect(out.routed[0]?.reason).toContain("not auto-sent");
  });
  it("sends exactly once when both switches are on and the rules pass", async () => {
    const t = setup([mk("a")], clean);
    const out = await runShadowApply(t.d, { AUTO_APPLY_SEND: "on" });
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(out.routed[0]?.reason).toContain("auto-sent: confirmed");
  });
  it("T-57: a failed send moves the row to hand_off with the reason", async () => {
    const t = setup([mk("a")], clean, { send: vi.fn(async () => ({ kind: "sent" as const, result: "failed" as const, detail: "locator.click: Timeout 10000ms exceeded" })) });
    const out = await runShadowApply(t.d, { AUTO_APPLY_SEND: "on" });
    expect(out.routed[0]).toMatchObject({ lane: "hand_off" });
    expect(out.routed[0]?.reason).toContain("auto-send failed:");
    expect(out.routed[0]?.reason).toContain("Timeout 10000ms");
    expect(t.record).toHaveBeenLastCalledWith("a", expect.objectContaining({ lane: "hand_off" }), NOW);
  });
  it("T-57: a refused send (already applied) and an unconfirmed click stay on auto: never retried, may have sent", async () => {
    const t = setup([mk("a")], clean, { send: vi.fn(async () => ({ kind: "sent" as const, result: "refused" as const, detail: "Already applied" })) });
    expect((await runShadowApply(t.d, { AUTO_APPLY_SEND: "on" })).routed[0]?.lane).toBe("auto");
    const u = setup([mk("b")], clean, { send: vi.fn(async () => ({ kind: "sent" as const, result: "unconfirmed" as const, detail: "no banner" })) });
    expect((await runShadowApply(u.d, { AUTO_APPLY_SEND: "on" })).routed[0]?.lane).toBe("auto");
  });
  it("T-153: an unconfirmed click with a post-click challenge re-lanes the row to hand_off", async () => {
    const t = setup([mk("a")], clean, {
      send: vi.fn(async () => ({ kind: "sent" as const, result: "unconfirmed" as const, detail: `Clicked submit. ${CHALLENGE_EVIDENCE}` })),
    });
    const out = await runShadowApply(t.d, { AUTO_APPLY_SEND: "on" });
    expect(out.routed[0]).toMatchObject({ lane: "hand_off", reason: POST_CLICK_CHALLENGE_REASON });
    expect(t.record).toHaveBeenLastCalledWith("a", { lane: "hand_off", reason: POST_CLICK_CHALLENGE_REASON }, NOW);
  });
  it("T-153: a host with 2+ post-click challenges in 7 days lanes its next row hand_off without sending", async () => {
    const t = setup([mk("a")], clean, {
      history: vi.fn(async () => ({ sentToday: 0, recent: [], challengedHosts: { "jobs.lever.co": 2 } })),
    });
    const out = await runShadowApply(t.d, { AUTO_APPLY_SEND: "on" });
    expect(t.send).not.toHaveBeenCalled();
    expect(out.routed[0]).toMatchObject({ lane: "hand_off", reason: expect.stringContaining("jobs.lever.co") });
    expect(t.record).toHaveBeenLastCalledWith("a", expect.objectContaining({ lane: "hand_off" }), NOW);
  });
  it("T-153: a host with only 1 post-click challenge in 7 days still auto-sends", async () => {
    const t = setup([mk("a")], clean, {
      history: vi.fn(async () => ({ sentToday: 0, recent: [], challengedHosts: { "jobs.lever.co": 1 } })),
    });
    await runShadowApply(t.d, { AUTO_APPLY_SEND: "on" });
    expect(t.send).toHaveBeenCalledTimes(1);
  });
  it("T-57: the reason an auto row was not attempted is stored on the row", async () => {
    const t = setup([mk("a")], clean, { runtimeOn: vi.fn(async () => false) });
    await runShadowApply(t.d, { AUTO_APPLY_SEND: "on" });
    expect(t.record).toHaveBeenLastCalledWith("a", expect.objectContaining({ lane: "auto", reason: expect.stringContaining("not auto-sent: /autoapply is off") }), NOW);
  });
  it("T-110: a skipped auto-send outcome is stored on the row so the scoreboard can count it", async () => {
    const detail = "an earlier auto-send attempt exists for this row; never repeated";
    const t = setup([mk("a")], clean, { send: vi.fn(async () => ({ kind: "skipped" as const, detail })) });
    const out = await runShadowApply(t.d, { AUTO_APPLY_SEND: "on" });
    expect(out.routed[0]).toMatchObject({ lane: "auto", reason: expect.stringContaining(`not auto-sent: ${detail}`) });
    expect(t.record).toHaveBeenLastCalledWith("a", expect.objectContaining({ lane: "auto", reason: expect.stringContaining(`not auto-sent: ${detail}`) }), NOW);
  });
  it("T-110: a lock-busy skip does not overwrite the lane reason with not auto-sent", async () => {
    const t = setup([mk("a")], clean, { send: vi.fn(async () => ({ kind: "skipped" as const, detail: LOCK_BUSY_SKIP_DETAIL })) });
    const out = await runShadowApply(t.d, { AUTO_APPLY_SEND: "on" });
    expect(t.record).toHaveBeenCalledTimes(1);
    expect(out.routed[0]?.reason).not.toContain("not auto-sent:");
  });
  it("sends nothing for a needs_you or hand_off row", async () => {
    const ask = { ...clean, requiredUnanswered: [{ selector: "#q", label: "Why us?", kind: "ask" as const, question: "q", required: true, fieldType: "text" as const, why: "w" }] };
    const t = setup([mk("a")], ask);
    await runShadowApply(t.d, { AUTO_APPLY_SEND: "on" });
    const t2 = setup([mk("b")], { ...clean, hasCaptcha: true });
    await runShadowApply(t2.d, { AUTO_APPLY_SEND: "on" });
    expect(t.send).not.toHaveBeenCalled();
    expect(t2.send).not.toHaveBeenCalled();
  });
  it("sends nothing when an answer has no trusted source", async () => {
    const t = setup([mk("a")], { ...clean, filledAnswers: [{ label: "Why us?", value: "v", fieldType: "text", editable: true, source: "unknown", confidence: 1 }] });
    await runShadowApply(t.d, { AUTO_APPLY_SEND: "on" });
    expect(t.send).not.toHaveBeenCalled();
  });
  it("stops at the daily cap, re-reading history after each send", async () => {
    let sent = 0;
    const t = setup([mk("a"), mk("b"), mk("c")], clean, {
      history: vi.fn(async () => ({ sentToday: sent, recent: [] })),
      send: vi.fn(async () => { sent += 1; return { kind: "sent" as const, detail: "confirmed" }; }),
    });
    await runShadowApply(t.d, { AUTO_APPLY_SEND: "on", AUTO_APPLY_DAILY_CAP: "2" });
    expect(sent).toBe(2);
  });
  it("sends one application per company within the pass", async () => {
    const recent: { company: string; at: Date }[] = [];
    const t = setup([mk("a", "Acme"), mk("b", "ACME Ltd"), mk("c", "Globex")], clean, {
      history: vi.fn(async () => ({ sentToday: recent.length, recent })),
      send: vi.fn(async (row) => { recent.push({ company: row.company, at: NOW }); return { kind: "sent" as const, detail: "confirmed" }; }),
    });
    await runShadowApply(t.d, { AUTO_APPLY_SEND: "on" });
    expect(recent.map((r) => r.company)).toEqual(["Acme", "Globex"]);
  });
  it("routes the row to needs_you when no clean cover letter exists", async () => {
    const t = setup([mk("a")], letterForm, { send: vi.fn(async () => ({ kind: "no-letter" as const, detail: "no letter" })) });
    const out = await runShadowApply(t.d, { AUTO_APPLY_SEND: "on" });
    expect(out.routed[0]).toMatchObject({ lane: "needs_you", reason: "no letter" });
    expect(t.record).toHaveBeenLastCalledWith("a", { lane: "needs_you", reason: "no letter" }, NOW);
  });
  it("a failing history lookup sends nothing, records the crash on the row, and does not fail the pass", async () => {
    const t = setup([mk("a")], clean, { history: vi.fn(async () => { throw new Error("db down"); }) });
    const out = await runShadowApply(t.d, { AUTO_APPLY_SEND: "on" });
    expect(t.send).not.toHaveBeenCalled();
    expect(out.routed).toHaveLength(1);
    expect(t.record).toHaveBeenLastCalledWith("a", expect.objectContaining({ lane: "auto", reason: expect.stringContaining("auto-send failed: db down") }), NOW);
  });
  it("a failing crash-record write after a failing history lookup still does not fail the pass", async () => {
    const t = setup([mk("a")], clean, { history: vi.fn(async () => { throw new Error("db down"); }) });
    let calls = 0;
    t.record.mockImplementation(async () => {
      calls += 1;
      if (calls === 2) throw new Error("db still down");
    });
    const out = await runShadowApply(t.d, { AUTO_APPLY_SEND: "on" });
    expect(out.routed).toHaveLength(1);
    expect(out.routed[0]?.reason).toContain("auto-send failed: db down");
  });
});

describe("resolved aggregator rows and auto-send (T-17)", () => {
  const resolvedRow = (): ShadowRow => ({ ...mk("r"), url: "https://www.arbeitnow.com/jobs/companies/acme/x-1" });
  const resolve = { resolveUrl: async () => "https://jobs.lever.co/acme/1", setUrl: async () => undefined };

  it("flag off (default): resolved, prepared and recorded, but never auto-sent", async () => {
    const t = setup([resolvedRow()], clean);
    const out = await runShadowApply({ ...t.d, ...resolve }, { AUTO_APPLY_SEND: "on", SHADOW_RESOLVE_AGGREGATORS: "on" });
    expect(t.send).not.toHaveBeenCalled();
    expect(t.d.prepare).toHaveBeenCalledTimes(1);
    expect(out.routed[0]?.reason).toContain("not auto-sent: resolved from an aggregator");
    expect(JSON.stringify(t.record.mock.calls)).toContain("resolved from an aggregator");
  });
  it("flag on: today's auto-send rules apply", async () => {
    const t = setup([resolvedRow()], clean);
    const out = await runShadowApply({ ...t.d, ...resolve }, { AUTO_APPLY_SEND: "on", SHADOW_RESOLVE_AGGREGATORS: "on", AUTO_APPLY_SEND_RESOLVED: "on" });
    expect(t.send).toHaveBeenCalledTimes(1);
    expect(out.routed[0]?.reason).toContain("auto-sent: confirmed");
  });
  it("a direct row is unaffected by the flag", async () => {
    const t = setup([mk("d")], clean);
    await runShadowApply({ ...t.d, ...resolve }, { AUTO_APPLY_SEND: "on", SHADOW_RESOLVE_AGGREGATORS: "on" });
    expect(t.send).toHaveBeenCalledTimes(1);
  });
  it("claim lost: no resolve, no setUrl, no record", async () => {
    const t = setup([resolvedRow()], clean);
    const resolveUrl = vi.fn(async () => "https://jobs.lever.co/acme/1");
    const setUrl = vi.fn(async () => undefined);
    await runShadowApply({ ...t.d, claim: async () => false, resolveUrl, setUrl }, { AUTO_APPLY_SEND: "on", SHADOW_RESOLVE_AGGREGATORS: "on" });
    expect(resolveUrl).not.toHaveBeenCalled();
    expect(setUrl).not.toHaveBeenCalled();
    expect(t.record).not.toHaveBeenCalled();
  });
  it("claims an aggregator row exactly once", async () => {
    const t = setup([resolvedRow()], clean);
    const claim = vi.fn(async () => true);
    await runShadowApply({ ...t.d, claim, ...resolve }, { SHADOW_RESOLVE_AGGREGATORS: "on" });
    expect(claim).toHaveBeenCalledTimes(1);
  });
  describe("same employer posting already applied to (T-85)", () => {
    const history = { sentToday: 0, recent: [{ company: "Acme", url: "https://jobs.lever.co/acme/1?src=x", at: new Date(NOW.getTime() - 86_400_000) }] };
    it("flag on: a second company spelling for the same posting is refused", async () => {
      const t = setup([resolvedRow()], clean, { history: vi.fn(async () => history) });
      const out = await runShadowApply({ ...t.d, ...resolve }, { AUTO_APPLY_SEND: "on", SHADOW_RESOLVE_AGGREGATORS: "on", AUTO_APPLY_SEND_RESOLVED: "on" });
      expect(t.send).not.toHaveBeenCalled();
      expect(out.routed[0]?.reason).toContain("already applied to this posting");
    });
    it("flag off: still never sent", async () => {
      const t = setup([resolvedRow()], clean, { history: vi.fn(async () => history) });
      await runShadowApply({ ...t.d, ...resolve }, { AUTO_APPLY_SEND: "on", SHADOW_RESOLVE_AGGREGATORS: "on", AUTO_APPLY_SEND_RESOLVED: "off" });
      expect(t.send).not.toHaveBeenCalled();
    });
    it("a direct row (no flag involved) for the same posting is refused too", async () => {
      const t = setup([{ ...mk("d", "Acme Holding"), url: "https://jobs.lever.co/acme/1" }], clean, { history: vi.fn(async () => history) });
      const out = await runShadowApply(t.d, { AUTO_APPLY_SEND: "on" });
      expect(t.send).not.toHaveBeenCalled();
      expect(out.routed[0]?.reason).toContain("already applied to this posting");
    });
  });
});
