import { describe, expect, it, vi } from "vitest";
import { urgentShadowRows } from "../../../src/tools/jobhunt/shadow-apply-report.js";
import type { ApplyProfile } from "../../../src/tools/jobhunt/apply-profile.js";
import type { JobSearchProfile } from "../../../src/tools/jobhunt/profile-config.js";
import { realShadowDeps, runShadowApply, shadowApplyEnabled, shadowPerRunCap, type ShadowDeps, type ShadowRow } from "../../../src/tools/jobhunt/shadow-apply.js";

vi.mock("../../../src/infra/logger.js", () => ({
  logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const mockResolve = vi.fn();
vi.mock("../../../src/tools/jobhunt/resume-pdf.js", () => ({
  resolveResumePdf: (...a: unknown[]) => mockResolve(...a),
  artifactDirForChat: (id: string) => `/art/${id}`,
}));
vi.mock("../../../src/infra/telegram-send.js", () => ({ jobsChatId: () => "jobs-chat" }));

const NOW = new Date("2026-11-15T12:00:00Z");
const PASS = JSON.stringify([{ gate: "Sponsor", status: "pass", evidence: "x" }]);
const mk = (id: string, url: string): ShadowRow => ({
  id, company: `Co ${id}`, title: "Engineer", url, track: "", gate_json: PASS,
  created_at: new Date(NOW.getTime() - 3_600_000), applied_at: null, skipped_at: null, liveness: "unknown", apply_lane_at: null,
});
const profile = (id: string): JobSearchProfile => ({ id, candidateName: id }) as JobSearchProfile;
const applyProfile = { first_name: "A", last_name: "B", email: "a@b.c", phone: "1" } as ApplyProfile;
const okSummary = { filled: 3, total: 3, filledLabels: [], filledAnswers: [], unanswered: [], requiredUnanswered: [], hasCaptcha: false, readyToSubmit: true };

function deps(rows: Record<string, ShadowRow[]>, over: Partial<ShadowDeps> = {}) {
  const prepare = vi.fn(async (url: string) => ({ ok: true as const, platform: "lever" as const, targetUrl: url, summary: okSummary, screenshotPng: Buffer.alloc(0) }));
  const record = vi.fn(async () => undefined);
  const send = vi.fn(async () => undefined);
  const d: ShadowDeps = {
    now: () => NOW,
    profiles: () => Object.keys(rows).map(profile),
    loadProfile: async () => applyProfile,
    loadDossier: async () => undefined,
    resumeFor: async () => undefined,
    candidates: async (id) => rows[id] ?? [],
    claim: async () => true,
    record,
    prepare,
    send,
    ...over,
  };
  return { d, prepare, record, send };
}

describe("env switches", () => {
  it("is on when unset or on, off for anything else", () => {
    expect(shadowApplyEnabled({})).toBe(true);
    expect(shadowApplyEnabled({ AUTO_APPLY_SHADOW: "off" })).toBe(false);
    expect(shadowApplyEnabled({ AUTO_APPLY_SHADOW: "ON" })).toBe(true);
  });
  it("cap defaults to 5 and rejects junk", () => {
    expect(shadowPerRunCap({})).toBe(5);
    expect(shadowPerRunCap({ AUTO_APPLY_PREPARE_PER_RUN: "2" })).toBe(2);
    expect(shadowPerRunCap({ AUTO_APPLY_PREPARE_PER_RUN: "0" })).toBe(5);
    expect(shadowPerRunCap({ AUTO_APPLY_PREPARE_PER_RUN: "x" })).toBe(5);
  });
});

describe("runShadowApply", () => {
  it("caps browser opens across profiles, oldest first, and leaves the rest for the next run", async () => {
    const rows = { p1: [1, 2, 3].map((n) => mk(`a${n}`, "https://jobs.lever.co/x/1")), p2: [mk("b1", "https://jobs.lever.co/y/2")] };
    const { d, prepare, record, send } = deps(rows);
    const out = await runShadowApply(d, { AUTO_APPLY_PREPARE_PER_RUN: "2" });
    expect(prepare).toHaveBeenCalledTimes(2);
    expect(record).toHaveBeenCalledTimes(2);
    expect(out.routed.map((r) => r.company)).toEqual(["Co a1", "Co a2"]);
    expect(send).toHaveBeenCalledTimes(1);
  });

  it("routes Workday without opening a browser and without using the cap", async () => {
    const { d, prepare, record } = deps({ p1: [mk("w", "https://acme.myworkdayjobs.com/en/job/1"), mk("l", "https://jobs.lever.co/x/1")] });
    const out = await runShadowApply(d, { AUTO_APPLY_PREPARE_PER_RUN: "1" });
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(out.routed.map((r) => r.lane)).toEqual(["hand_off", "auto"]);
    expect(out.routed[0]?.reason).toMatch(/Workday/);
    expect(record).toHaveBeenCalledTimes(2);
  });

  it("skips rows another run already claimed, and rows the selection rule rejects", async () => {
    const stale = { ...mk("old", "https://jobs.lever.co/x/1"), applied_at: NOW };
    const { d, prepare } = deps({ p1: [mk("a", "https://jobs.lever.co/x/1"), stale] }, { claim: async () => false });
    const out = await runShadowApply(d, {});
    expect(prepare).not.toHaveBeenCalled();
    expect(out.routed).toEqual([]);
  });

  it("records a crashed form run as a hand-off and carries on; sends nothing when nothing routed", async () => {
    const boom = vi.fn(async () => { throw new Error("browser died"); });
    const { d, record } = deps({ p1: [mk("a", "https://jobs.lever.co/x/1")] }, { prepare: boom });
    const out = await runShadowApply(d, {});
    expect(out.routed[0]?.lane).toBe("hand_off");
    expect(record).toHaveBeenCalledTimes(1);
    const none = deps({ p1: [] });
    await runShadowApply(none.d, {});
    expect(none.send).not.toHaveBeenCalled();
  });

  it("evening batch on: nothing per sweep, the evening digest lists what waits (T-32)", async () => {
    const { d, send, record } = deps({ p1: [mk("a", "https://jobs.lever.co/x/1"), mk("w", "https://acme.myworkdayjobs.com/en/job/1")] });
    const out = await runShadowApply(d, { APPLY_EVENING_BATCH: " ON " });
    expect(out.routed).toHaveLength(2);
    expect(record).toHaveBeenCalledTimes(2);
    expect(send).not.toHaveBeenCalled();
  });

  it("evening batch on: a send in his name and a broken send are still told, other rows are not", () => {
    const r = (reason: string) => ({ company: "C", title: "T", profileId: "p", lane: "auto" as const, reason });
    const rows = [r("ready"), r("ready; not auto-sent: daily limit"), r("auto-sent: confirmed"), r("ready; auto-send failed: db down")];
    expect(urgentShadowRows(rows).map((x) => x.reason)).toEqual(["auto-sent: confirmed", "ready; auto-send failed: db down"]);
  });

  it("a failed Telegram send does not throw", async () => {
    const { d } = deps({ p1: [mk("a", "https://jobs.lever.co/x/1")] }, { send: async () => { throw new Error("tg down"); } });
    await expect(runShadowApply(d, {})).resolves.toBeDefined();
  });

  it("skips a profile with no usable apply profile", async () => {
    const { d, prepare } = deps({ p1: [mk("a", "https://jobs.lever.co/x/1")] }, { loadProfile: async () => null });
    await runShadowApply(d, {});
    expect(prepare).not.toHaveBeenCalled();
  });
});

describe("resume fallback chain", () => {
  it("routeOne hands the jobs profile and apply profile to resumeFor and the result to prepare", async () => {
    const resumeFor = vi.fn(async () => "/art/jobs-chat/cv-base-p1.pdf");
    const { d, prepare } = deps({ p1: [mk("r1", "https://jobs.lever.co/x/1")] }, { resumeFor });
    await runShadowApply(d, {});
    expect(resumeFor).toHaveBeenCalledWith(expect.objectContaining({ id: "r1" }), expect.objectContaining({ id: "p1" }), applyProfile);
    expect((prepare.mock.calls[0] as unknown[] | undefined)?.[3]).toEqual({ resumePath: "/art/jobs-chat/cv-base-p1.pdf" });
  });

  it("real resumeFor uses the shared chain in the jobs chat artifact dir", async () => {
    mockResolve.mockResolvedValue({ ok: true, pdfPath: "/art/jobs-chat/cv-base-p1.pdf" });
    const row = mk("r2", "https://jobs.lever.co/x/1");
    const out = await realShadowDeps().resumeFor(row, profile("p1"), applyProfile);
    expect(out).toBe("/art/jobs-chat/cv-base-p1.pdf");
    expect(mockResolve).toHaveBeenCalledWith(row, expect.objectContaining({ id: "p1" }), applyProfile, "/art/jobs-chat");
  });

  it("real resumeFor returns undefined when resolution fails", async () => {
    mockResolve.mockResolvedValue({ ok: false, reason: "base CV read failed" });
    expect(await realShadowDeps().resumeFor(mk("r3", "https://jobs.lever.co/x/1"), profile("p1"), applyProfile)).toBeUndefined();
  });
});

describe("aggregator rows (T-17)", () => {
  const ON = { SHADOW_RESOLVE_AGGREGATORS: "on" };
  const ARB = "https://www.arbeitnow.com/jobs/companies/acme/engineer-berlin-1";
  const HIM = "https://himalayas.app/companies/acme/jobs/research-scientist?utm_source=api";

  it("resolves an Arbeitnow row to the employer URL, stores it, prepares that URL and counts it", async () => {
    const resolveUrl = vi.fn(async () => "https://jobs.lever.co/acme/123");
    const setUrl = vi.fn(async () => undefined);
    const { d, prepare, record } = deps({ p1: [mk("r1", ARB)] }, { resolveUrl, setUrl });
    const out = await runShadowApply(d, ON);
    expect(setUrl).toHaveBeenCalledWith("r1", "https://jobs.lever.co/acme/123", "resolved to jobs.lever.co");
    expect(prepare.mock.calls[0]?.[0]).toBe("https://jobs.lever.co/acme/123");
    expect(record).toHaveBeenCalledTimes(1);
    expect(out.resolved).toBe(1);
    expect(out.dropped).toBe(0);
  });

  it("drops a Himalayas row with no employer link before tailoring and keeps it out of the summary", async () => {
    const resolveUrl = vi.fn(async (u: string) => u);
    const tailorRow = vi.fn(async () => null);
    const { d, prepare, record, send } = deps({ p1: [mk("h1", HIM)] }, { resolveUrl, tailorRow });
    const out = await runShadowApply(d, ON);
    expect(prepare).not.toHaveBeenCalled();
    expect(tailorRow).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledTimes(1);
    const [id, verdict] = record.mock.calls[0] as unknown as [string, { lane: string; reason: string }];
    expect(id).toBe("h1");
    expect(verdict.lane).toBe("hand_off");
    expect(verdict.reason).toMatch(/no employer link found/i);
    expect(verdict.reason).not.toMatch(/with no apply form/i);
    expect(out.dropped).toBe(1);
    expect(out.routed).toEqual([]);
    // Only the one count line: no per-row "aggregator page" hand-off message.
    expect(send).toHaveBeenCalledTimes(1);
    expect(String((send.mock.calls[0] as unknown[])[0])).not.toMatch(/aggregator page/i);
  });

  it("writes one audit row per dropped aggregator row, after the lane is recorded (T-42)", async () => {
    const recordDropped = vi.fn(async (_id: string, _p: string) => undefined);
    const { d } = deps({ p1: [mk("h1", HIM)] }, { resolveUrl: async (u) => u, recordDropped });
    await runShadowApply(d, ON);
    expect(recordDropped).toHaveBeenCalledWith("h1", "p1", "no employer link");
    const failing = deps({ p1: [mk("h2", HIM)] }, { resolveUrl: async (u) => u, recordDropped: async () => { throw new Error("db"); } });
    const out = await runShadowApply(failing.d, ON);
    expect(out.dropped).toBe(1);
    expect(failing.record).toHaveBeenCalledTimes(1);
  });

  it("prints the resolved and dropped counts in the summary", async () => {
    const { d, send } = deps({ p1: [mk("h1", HIM), mk("r1", ARB)] }, { resolveUrl: async (u) => (u === ARB ? "https://jobs.lever.co/acme/1" : u), setUrl: async () => undefined });
    await runShadowApply(d, ON);
    expect(send.mock.calls.map((c) => String((c as unknown[])[0] ?? ""))).toContain("Aggregator rows: 1 resolved to an employer form, 1 left out (no employer link).");
  });

  it("drops a Jobicy row without fetching anything", async () => {
    const { d, record } = deps({ p1: [mk("j1", "https://jobicy.com/jobs/123-x")] }, { resolveUrl: async (u) => u });
    const out = await runShadowApply(d, ON);
    expect(out.dropped).toBe(1);
    expect(record).toHaveBeenCalledTimes(1);
  });

  it("leaves non-aggregator rows alone", async () => {
    const resolveUrl = vi.fn(async (u: string) => u);
    const { d } = deps({ p1: [mk("l1", "https://jobs.lever.co/x/1")] }, { resolveUrl });
    await runShadowApply(d, ON);
    expect(resolveUrl).not.toHaveBeenCalled();
  });

  it("flag OFF (default): Arbeitnow, Himalayas and Jobicy rows are routed as before, nothing resolved, stored or counted", async () => {
    const resolveUrl = vi.fn(async () => "https://jobs.lever.co/acme/123");
    const setUrl = vi.fn(async () => undefined);
    const rows = [mk("a1", ARB), mk("h1", HIM), mk("j1", "https://jobicy.com/jobs/123-x")];
    const { d, prepare, record, send } = deps({ p1: rows }, { resolveUrl, setUrl });
    const out = await runShadowApply(d, {});
    expect(resolveUrl).not.toHaveBeenCalled();
    expect(setUrl).not.toHaveBeenCalled();
    expect(prepare).not.toHaveBeenCalled();
    expect(record).toHaveBeenCalledTimes(3);
    expect(out.routed).toHaveLength(3);
    expect(out.routed.every((r) => r.lane === "hand_off" && /aggregator page/i.test(r.reason))).toBe(true);
    expect(out.resolved + out.dropped).toBe(0);
    const sent = send.mock.calls.map((c) => String((c as unknown[])[0]));
    expect(sent.some((m) => m.includes("Aggregator rows:"))).toBe(false);
  });

  it("T-19: resolved plus direct rows never exceed the per-run prepare cap", async () => {
    const resolveUrl = vi.fn(async () => "https://jobs.lever.co/acme/123");
    const rows = [mk("r1", ARB), mk("d1", "https://jobs.lever.co/a/1"), mk("d2", "https://jobs.lever.co/b/2"), mk("d3", "https://jobs.lever.co/c/3")];
    const { d, prepare } = deps({ p1: rows }, { resolveUrl, setUrl: async () => undefined });
    await runShadowApply(d, { ...ON, AUTO_APPLY_PREPARE_PER_RUN: "3" });
    expect(prepare).toHaveBeenCalledTimes(3);
  });

  it("T-19: a throw from setUrl is logged, the claim is released, and the other rows still run", async () => {
    const release = vi.fn(async () => undefined);
    const setUrl = vi.fn(async () => { throw new Error("db down"); });
    const resolveUrl = vi.fn(async () => "https://jobs.lever.co/acme/123");
    const { d, prepare } = deps({ p1: [mk("r1", ARB), mk("d1", "https://jobs.lever.co/a/1")] }, { resolveUrl, setUrl, release });
    const out = await runShadowApply(d, ON);
    expect(release).toHaveBeenCalledWith("r1");
    expect(prepare).toHaveBeenCalledTimes(1);
    expect(out.routed).toHaveLength(1);
  });

  it("T-19: a throw from claim or record on one aggregator row does not stop the pass", async () => {
    const claim = vi.fn(async (id: string) => { if (id === "r1") throw new Error("claim failed"); return true; });
    const record = vi.fn(async (id: string) => { if (id === "r2") throw new Error("record failed"); });
    const { d, prepare } = deps({ p1: [mk("r1", ARB), mk("r2", HIM), mk("d1", "https://jobs.lever.co/a/1")] }, { claim, record, resolveUrl: async (u) => u });
    await expect(runShadowApply(d, ON)).resolves.toBeDefined();
    expect(prepare).toHaveBeenCalledTimes(1);
  });
});

describe("T-58 resolveRow outcome", () => {
  const HIM2 = "https://himalayas.app/companies/x/jobs/y";
  it("a name-resolved row is prepared on the employer URL", async () => {
    const setUrl = vi.fn(async () => undefined);
    const resolveRow = vi.fn(async () => ({ url: "https://jobs.lever.co/acme/1", outcome: "resolved to jobs.lever.co" }));
    const { d, prepare } = deps({ p1: [mk("h1", HIM2)] }, { resolveRow, setUrl });
    const out = await runShadowApply(d, { SHADOW_RESOLVE_AGGREGATORS: "on" });
    expect(out.resolved).toBe(1);
    expect(setUrl).toHaveBeenCalledWith("h1", "https://jobs.lever.co/acme/1", "resolved to jobs.lever.co");
    expect(prepare).toHaveBeenCalled();
  });
  it("a dropped row records the per-row outcome in its reason and audit", async () => {
    const recordDropped = vi.fn(async () => undefined);
    const resolveRow = vi.fn(async () => ({ url: null, outcome: "blocked 403; no board match" }));
    const { d, record } = deps({ p1: [mk("h1", HIM2)] }, { resolveRow, recordDropped });
    await runShadowApply(d, { SHADOW_RESOLVE_AGGREGATORS: "on" });
    expect(String((record.mock.calls[0] as unknown[])[1] && JSON.stringify((record.mock.calls[0] as unknown[])[1]))).toMatch(/blocked 403; no board match/);
    expect(recordDropped).toHaveBeenCalledWith("h1", "p1", "blocked 403; no board match");
  });
});
