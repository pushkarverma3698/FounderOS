/** T-155: a strong new job arrives right after the sweep that caught it, a few a day, never at night, never twice. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { JobApplication } from "../../../src/db/schema.js";
import { FRESH_PER_DAY, runFreshJobs, runFreshJobsAfterSweep, type FreshDeps } from "../../../src/jobs/ready-jobs-fresh.js";
import { freshCard, type ReadyPack } from "../../../src/jobs/ready-jobs-format.js";
import { rankReadyJobs, type ShownJobs } from "../../../src/jobs/ready-jobs-pick.js";
import { readyState, runReadyJobsCron } from "../../../src/jobs/ready-jobs.js";

const NOW = new Date("2026-12-30T08:00:00Z"); // 13:30 in India
const PDF = Buffer.from("%PDF-1.7 cv");
const ago = (min: number): Date => new Date(NOW.getTime() - min * 60_000);
const row = (n: number, over: Partial<JobApplication> = {}): JobApplication =>
  ({
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, company: `Co ${n}`, title: "Engineer", url: `https://jobs.example/${n}`, country: "NL",
    sponsor_verdict: "sponsor", stage: "screened", applied_at: null, skipped_at: null, liveness: "unknown", liveness_checked_at: null, posted_at: ago(40), created_at: ago(5),
    tailor_status: "tailored", tailored_cv_s3_key: `cv/${n}.pdf`, apply_lane: "needs_you", apply_lane_reason: "1 required question(s) unanswered: CTC", brief_rank: null,
    ats_json: JSON.stringify({ matchedSkills: ["TypeScript", "Node.js", "SQL"], missingSkills: ["Kotlin"], finalOverlapRatio: 0.75, tailored: true }), ...over,
  }) as JobApplication;

function setup(rows: JobApplication[], over: Partial<FreshDeps> = {}) {
  const log: string[] = [];
  const checked: string[] = [];
  const deps: FreshDeps = {
    candidate: "Pushkar Verma", timeZone: "Asia/Kolkata", now: () => NOW, rows: async () => rows,
    checkOpen: async (asked) => { checked.push(...asked.map((r) => r.company)); return asked.map((r) => ({ ...r, liveness: "live", liveness_checked_at: NOW })); },
    cv: async () => PDF, letter: async (r) => ({ ok: true, text: `Dear ${r.company}`, pdf: PDF }), answerUrl: () => null,
    send: async (html) => void log.push(html), sendFiles: async (files) => void log.push(`files: ${files.map((f) => f.name).join(" ")}`),
    ...readyState, ...over,
  };
  return { deps, log, checked };
}

let dir: string;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), "fresh-jobs-")); vi.stubEnv("FOUNDEROS_DATA_ROOT", dir); });
afterEach(() => { vi.unstubAllEnvs(); fs.rmSync(dir, { recursive: true, force: true }); });

describe("a new job after the sweep", () => {
  it("sends its files, then its card, with no header", async () => {
    const { deps, log } = setup([row(1)]);
    expect(await runFreshJobs(deps)).toBe(1);
    expect(log).toHaveLength(2);
    expect(log[0]).toBe("files: Pushkar-Verma-CV-Co-1.pdf Pushkar-Verma-Cover-Letter-Co-1.pdf");
    expect(log[1]).toContain("New: Co 1");
    expect(log[1]).toContain("posted 40 min ago, caught 5 min ago");
  });

  it("sends at most 2 a sweep, and the rest on the next one, none twice", async () => {
    const { deps, log } = setup([row(1), row(2), row(3)]);
    expect(await runFreshJobs(deps)).toBe(2);
    expect(await runFreshJobs(deps)).toBe(1);
    expect(await runFreshJobs(deps)).toBe(0);
    expect(log.filter((l) => l.includes("New: "))).toHaveLength(3);
  });

  it("stops for the day at the cap; the morning five do not count against it", async () => {
    const seen = (via?: "fresh"): ShownJobs => Object.fromEntries(Array.from({ length: FRESH_PER_DAY }, (_, i) => [`x${i}`, { at: ago(60).toISOString(), company: `Old ${i}`, ...(via ? { via } : {}) }]));
    readyState.writeShown(seen());
    expect(await runFreshJobs(setup([row(1)]).deps)).toBe(1);
    readyState.writeShown(seen("fresh"));
    expect(await runFreshJobs(setup([row(2)]).deps)).toBe(0);
  });

  it.each([["22:10", "2026-12-30T16:40:00Z", 0], ["08:40", "2026-12-30T03:10:00Z", 0], ["09:05", "2026-12-30T03:35:00Z", 1]])("at %s his time", async (_t, iso, sent) => {
    const now = new Date(iso);
    const { deps } = setup([row(1, { created_at: new Date(now.getTime() - 60_000), posted_at: new Date(now.getTime() - 60_000) })], { now: () => now });
    expect(await runFreshJobs(deps)).toBe(sent);
  });

  it.each([
    ["caught 13 h ago", { created_at: ago(13 * 60) }], ["posted 3 days ago", { posted_at: ago(3 * 1440) }], ["no posting date", { posted_at: null }],
    ["no tailored CV yet", { tailor_status: null }], ["already applied", { applied_at: NOW }], ["already sent by the bot", { apply_lane_reason: "auto-sent: no confirmation" }],
  ])("nothing is sent or checked for a job %s", async (_why, over) => {
    const { deps, log, checked } = setup([row(1, over as Partial<JobApplication>)]);
    expect(await runFreshJobs(deps)).toBe(0);
    expect([...log, ...checked]).toEqual([]);
  });

  it("a job that has closed since is not sent", async () => {
    const { deps, log } = setup([row(1)], { checkOpen: async (rows) => rows.map((r) => ({ ...r, liveness: "expired", liveness_checked_at: NOW })) });
    expect(await runFreshJobs(deps)).toBe(0);
    expect(log).toEqual([]);
  });
});

describe("failures stay quiet and small", () => {
  it("one job's failure does not cost him the other", async () => {
    const { deps, log } = setup([row(1), row(2)], { cv: async (r) => { if (r.company === "Co 1") throw new Error("storage"); return PDF; } });
    expect(await runFreshJobs(deps)).toBe(1);
    expect(log.at(-1)).toContain("New: Co 2");
  });

  it("files that do not arrive are said on the card, and the job does not repeat every sweep", async () => {
    const { deps, log } = setup([row(1)], { sendFiles: async () => { throw new Error("413"); } });
    expect(await runFreshJobs(deps)).toBe(1);
    expect(log[0]).toContain("files could not be sent");
    expect(await runFreshJobs(deps)).toBe(0);
  });

  it("files that arrived without their card are not sent again every sweep", async () => {
    const { deps, log } = setup([row(1)], { send: async () => { throw new Error("400"); } });
    expect(await runFreshJobs(deps)).toBe(0);
    await runFreshJobs(deps);
    expect(log).toHaveLength(1);
  });

  it("a job of which nothing arrived is tried again on the next sweep", async () => {
    const down = async (): Promise<void> => { throw new Error("offline"); };
    expect(await runFreshJobs(setup([row(1)], { send: down, sendFiles: down }).deps)).toBe(0);
    expect(await runFreshJobs(setup([row(1)]).deps)).toBe(1);
  });

  it("/ready during a push runs right after it instead of being lost", async () => {
    let release = (): void => undefined;
    const order: string[] = [];
    const push = runFreshJobsAfterSweep(() => new Promise<void>((r) => { release = () => { order.push("push"); r(); }; }));
    const ready = runReadyJobsCron(async () => void order.push("ready"));
    expect(order).toEqual([]);
    release();
    await Promise.all([push, ready]);
    expect(order).toEqual(["push", "ready"]);
  });

  it("a crash never reaches the sweep, and a running /ready is not doubled", async () => {
    await expect(runFreshJobsAfterSweep(async () => { throw new Error("db down"); })).resolves.toBeUndefined();
    let release = (): void => undefined;
    const morning = runReadyJobsCron(() => new Promise<void>((r) => { release = r; }));
    const job = vi.fn(async () => 0);
    await runFreshJobsAfterSweep(job);
    expect(job).not.toHaveBeenCalled();
    release();
    await morning;
  });
});

describe("one main button", () => {
  const pack = (over: Partial<JobApplication>, answerUrl: string | null): ReadyPack => ({ row: row(1, over), cv: PDF, letter: { ok: true, text: "Dear", pdf: PDF }, answerUrl });
  const buttons = (p: ReadyPack) => freshCard(p, NOW, true).keyboard;
  it.each([
    ["auto", "https://a.example/apply?t=1", "🚀 Review and send", "https://a.example/apply?t=1"],
    ["needs_you", "https://a.example/apply?t=1", "✍ Answer and send", "https://a.example/apply?t=1"],
    ["hand_off", "https://a.example/apply/x", "🔗 Open the form", "https://jobs.example/1"],
  ])("%s", (lane, answerUrl, text, url) => {
    const kb = buttons(pack({ apply_lane: lane } as Partial<JobApplication>, answerUrl));
    expect(kb[0]).toEqual([{ text, url }]);
    expect(kb.at(-1)!.map((b) => b.text)).toEqual(["✅ Applied", "⏭ Skip"]);
  });

  it("without an answer page the main button prepares it", () => {
    expect(buttons(pack({}, null))[0]).toEqual([{ text: "🚀 Prepare", callback_data: expect.stringContaining(row(1).id) }]);
  });

  it("stays under Telegram's limit with a very long letter", () => {
    const p = { ...pack({}, null), letter: { ok: true as const, text: "word ".repeat(3000), pdf: PDF } };
    expect(freshCard(p, NOW, true).text.length).toBeLessThan(4096);
  });
});

describe("which job comes first", () => {
  const live = { liveness: "live", liveness_checked_at: NOW };
  const order = (...rows: JobApplication[]) => rankReadyJobs(rows, {}, NOW).map((r) => r.company);
  it("a form without a bot check beats an equal one with it", () => {
    expect(order(row(1, { ...live, apply_lane: "hand_off", apply_lane_reason: "Bot check on the form (hCaptcha)" }), row(2, live))).toEqual(["Co 2", "Co 1"]);
  });
  it("a middleman listing comes after an equal employer, but is not dropped", () => {
    expect(order(row(1, { ...live, company: "Jobgether" }), row(2, live))).toEqual(["Co 2", "Jobgether"]);
  });
});
