/** 5 ready jobs a day (T-145): what arrives, once a day, and what happens when a part of it fails. */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/infra/screen-log.js", () => ({ noteFounderText: vi.fn(async () => true), installScreenCapture: vi.fn(), screenQuiet: async <T>(fn: () => Promise<T>): Promise<T> => fn() }));

import type { JobApplication } from "../../../src/db/schema.js";
import { buildChatAccessConfig } from "../../../src/gateway/chat-access.js";
import { registerJobsHandlers } from "../../../src/jobs/bot.js";
import { handleReady, readyState, runReadyJobs, runReadyJobsCron, type ReadyDeps } from "../../../src/jobs/ready-jobs.js";
import { readyCard, readyFiles, type ReadyPack } from "../../../src/jobs/ready-jobs-format.js";
import { JOBS_CRONS } from "../../../src/jobs/scheduler.js";

const NOW = new Date("2026-12-29T03:20:00Z");
const PDF = Buffer.from("%PDF-1.7 cv");
const row = (n: number, over: Partial<JobApplication> = {}): JobApplication =>
  ({
    id: `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`, company: `Co ${n}`, title: "Engineer", url: `https://jobs.example/${n}`, country: "NL",
    sponsor_verdict: "sponsor", stage: "screened", applied_at: null, skipped_at: null, liveness: "live", liveness_checked_at: NOW, posted_at: new Date("2026-12-20T00:00:00Z"),
    tailor_status: "tailored", tailored_cv_s3_key: `cv/${n}.pdf`, apply_lane: "hand_off", apply_lane_reason: "Bot check on the form", brief_rank: n,
    ats_json: JSON.stringify({ matchedSkills: ["TypeScript", "Node.js", "SQL"], missingSkills: ["Kotlin"], finalOverlapRatio: 0.75, tailored: true }), ...over,
  }) as JobApplication;

function setup(rows: JobApplication[], over: Partial<ReadyDeps> = {}) {
  const log: string[] = [];
  const deps: ReadyDeps = {
    candidate: "Pushkar Verma",
    now: () => NOW,
    rows: async () => rows,
    cv: async () => PDF,
    letter: async (r) => ({ ok: true, text: `Dear ${r.company}`, pdf: PDF }),
    answerUrl: () => null,
    send: async (html) => void log.push(html),
    sendFiles: async (files) => void log.push(`files: ${files.map((f) => f.name).join(" ")}`),
    ...readyState,
    ...over,
  };
  return { deps, log };
}

let dir: string;
beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), "ready-jobs-"));
  vi.stubEnv("FOUNDEROS_DATA_ROOT", dir);
});
afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(dir, { recursive: true, force: true });
});
const seven = () => Array.from({ length: 7 }, (_, i) => row(i + 1));

describe("the morning run", () => {
  it("sends a header, then CV and letter followed by the card for each of 5 jobs", async () => {
    const { deps, log } = setup(seven());
    expect(await runReadyJobs(deps, true)).toEqual({ status: "sent", delivered: 5 });
    expect(log).toHaveLength(11);
    expect(log[0]).toContain("5 jobs ready to submit");
    expect(log[0]).toContain("tap Applied: that also stops auto-apply");
    expect(log[1]).toBe("files: Pushkar-Verma-CV-Co-1.pdf Pushkar-Verma-Cover-Letter-Co-1.pdf");
    expect(log[2]).toContain("1 of 5: Co 1");
    expect(log[10]).toContain("5 of 5: Co 5");
  });

  it("runs once a day; the next day brings only jobs he has not seen", async () => {
    const { deps, log } = setup(seven());
    await runReadyJobs(deps, true);
    expect(await runReadyJobs(deps, true)).toEqual({ status: "already", delivered: 0 });
    expect(log).toHaveLength(11);
    const nextDay = { ...deps, now: () => new Date(NOW.getTime() + 86_400_000) };
    expect(await runReadyJobs(nextDay, true)).toEqual({ status: "sent", delivered: 2 });
    expect(log.slice(11).join("\n")).not.toContain("Co 5");
  });

  it("/ready gives the next jobs on the same day", async () => {
    const { deps } = setup(seven());
    await runReadyJobs(deps, true);
    expect(await runReadyJobs(deps, false)).toEqual({ status: "sent", delivered: 2 });
  });

  it("says so in one line when nothing is ready", async () => {
    const { deps, log } = setup([row(1, { liveness: "dead" })]);
    expect(await runReadyJobs(deps, true)).toEqual({ status: "empty", delivered: 0 });
    expect(log).toEqual([expect.stringContaining("No new job is ready")]);
  });
});

describe("when a part fails", () => {
  it("a job without a readable CV is replaced by the next one", async () => {
    const { deps, log } = setup(seven(), { cv: async (r) => (r.company === "Co 1" ? null : PDF) });
    expect((await runReadyJobs(deps, true)).delivered).toBe(5);
    expect(log.join("\n")).not.toContain("Co 1<");
  });

  it("a letter that cannot be written costs only the letter, and the card says why", async () => {
    const { deps, log } = setup([row(1), row(2)], {
      letter: async (r) => {
        if (r.company === "Co 1") throw new Error("disk full");
        return { ok: false, reason: "model rate-limited" };
      },
    });
    expect((await runReadyJobs(deps, true)).delivered).toBe(2);
    expect(log[1]).toBe("files: Pushkar-Verma-CV-Co-1.pdf");
    expect(log[2]).toContain("No cover letter: disk full");
    expect(log[4]).toContain("No cover letter: model rate-limited");
  });

  it("a job whose files or card did not arrive is offered again; the others are not", async () => {
    const { deps, log } = setup([row(1), row(2), row(3)], {});
    const flaky: ReadyDeps = {
      ...deps,
      sendFiles: async (files) => (files[0]?.name.includes("Co-1") ? Promise.reject(new Error("too large")) : deps.sendFiles(files)),
      send: async (html) => (html.includes("Co 2") ? Promise.reject(new Error("429")) : deps.send(html)),
    };
    expect(await runReadyJobs(flaky, true)).toEqual({ status: "sent", delivered: 2 });
    expect(log.join("\n")).toContain("files could not be sent");
    log.length = 0;
    expect((await runReadyJobs(deps, false)).delivered).toBe(2);
    expect(log.join("\n")).toContain("Co 1");
    expect(log.join("\n")).toContain("Co 2");
    expect(log.join("\n")).not.toContain("Co 3");
  });

  it("nothing delivered: one failure line, and the day can be run again", async () => {
    const { deps, log } = setup(seven());
    const down = { ...deps, rows: async () => Promise.reject(new Error("db down")) };
    expect(await runReadyJobs(down, true)).toEqual({ status: "failed", delivered: 0 });
    expect(log).toEqual([expect.stringContaining("Send /ready to try again")]);
    expect((await runReadyJobs(deps, true)).status).toBe("sent");
  });

  it("a damaged record of shown jobs stops the run with the failure line, so nothing is repeated blindly", async () => {
    const { deps, log } = setup(seven());
    fs.mkdirSync(path.join(dir, "ready-jobs"));
    fs.writeFileSync(path.join(dir, "ready-jobs", "shown.json"), '{"row":"x"}');
    expect((await runReadyJobs(deps, true)).status).toBe("failed");
    expect(log).toHaveLength(1);
  });

  it("every CV unreadable is a failure, not a quiet day", async () => {
    const { deps, log } = setup(seven(), { cv: async () => null });
    expect((await runReadyJobs(deps, true)).status).toBe("failed");
    expect(log).toEqual([expect.stringContaining("Send /ready to try again")]);
  });

  it("Telegram down entirely: resolves as failed instead of throwing", async () => {
    const { deps } = setup(seven(), { send: async () => Promise.reject(new Error("offline")) });
    expect((await runReadyJobs(deps, true)).status).toBe("failed");
  });
});

describe("the card", () => {
  const pack = (over: Partial<JobApplication> = {}, letter = "Dear team"): ReadyPack => ({ row: row(1, over), cv: PDF, letter: { ok: true, text: letter, pdf: PDF }, answerUrl: null });

  it("says what it is, why it fits, what is missing and how the form behaves", () => {
    const { text, keyboard } = readyCard(1, 5, pack({ company: "R&D <Labs>" }), true);
    expect(text).toContain("<b>1 of 5: R&amp;D &lt;Labs&gt;</b>");
    expect(text).toContain('<a href="https://jobs.example/1">Engineer</a>');
    expect(text).toContain("Netherlands · licensed sponsor · posted 2026-12-20");
    expect(text).toContain("Why it fits: TypeScript, Node.js, SQL (CV match 75%)");
    expect(text).toContain("Not in your CV: Kotlin");
    expect(text).toContain("The form: Bot check on the form");
    expect(keyboard.flat().map((b) => b.text)).toEqual(["📋 Copy answers 1", "🔗 Job 1", "✅ Applied 1", "⏭ Skip 1"]);
  });

  it("offers Prepare for a form the engine can fill, and leaves the sponsor out for India", () => {
    const { text, keyboard } = readyCard(1, 1, pack({ apply_lane: "auto", country: "IN" }), true);
    expect(text).toContain("tap Prepare");
    expect(text).not.toContain("sponsor");
    expect(keyboard.flat()[0]?.text).toBe("🚀 Prepare 1");
  });

  it("stays inside one Telegram message with a very long letter", () => {
    const { text } = readyCard(1, 5, pack({ apply_lane_reason: "why ".repeat(500) }, "word ".repeat(3000)), false);
    expect(text.length).toBeLessThan(4096);
    expect(text.endsWith("</blockquote>")).toBe(true);
  });

  it("names the files for the recruiter, safe for any company name", () => {
    expect(readyFiles("Pushkar Verma", pack({ company: "../Société / 株式会社" })).map((f) => f.name)).toEqual(["Pushkar-Verma-CV-Socie-te.pdf", "Pushkar-Verma-Cover-Letter-Socie-te.pdf"]);
  });
});

describe("/ready and the cron", () => {
  const OWNER = 6_000_001;
  const ctx = (from: number) => ({ chat: { id: from, type: "private" }, from: { id: from }, reply: vi.fn(async (_t: string) => ({})) });

  it("08:50 in his timezone, and /ready is registered", () => {
    expect(JOBS_CRONS.find((c) => c.name === "ready-jobs")).toMatchObject({ expr: "50 8 * * *", local: true });
    const names: string[] = [];
    const bot = { use: vi.fn(), command: (name: string) => names.push(name), on: vi.fn(), catch: vi.fn() };
    registerJobsHandlers(bot as never, buildChatAccessConfig({ primaryChatId: String(OWNER), allowedChatIds: "", ownerUserId: String(OWNER) }));
    expect(names).toContain("ready");
  });

  it("answers at once, and neither a second /ready nor the cron starts a second run", async () => {
    let finish = (): void => undefined;
    const job = vi.fn(() => new Promise<void>((resolve) => (finish = resolve)));
    const [first, second] = [ctx(OWNER), ctx(OWNER)];
    await handleReady(first as never, String(OWNER), job);
    await handleReady(second as never, String(OWNER), job);
    await runReadyJobsCron(job);
    expect(job).toHaveBeenCalledTimes(1);
    expect(job).toHaveBeenCalledWith("founder", false);
    expect(first.reply).toHaveBeenCalledWith(expect.stringContaining("Preparing your next 5 jobs"));
    expect(second.reply).toHaveBeenCalledWith(expect.stringContaining("already being prepared"));
    finish();
    await new Promise((r) => setImmediate(r));
    const cron = runReadyJobsCron(job);
    expect(job).toHaveBeenLastCalledWith("jobs", true);
    finish();
    await cron;
  });

  it("does nothing for anyone else", async () => {
    const job = vi.fn(async () => undefined);
    const other = ctx(6_000_002);
    await handleReady(other as never, String(OWNER), job);
    expect(job).not.toHaveBeenCalled();
    expect(other.reply).toHaveBeenCalledWith(expect.stringContaining("Only the founder"));
  });
});
