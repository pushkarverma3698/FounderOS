import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mkdtemp, mkdir, readdir, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

const sendMessageTo = vi.fn(async () => undefined);
vi.mock("../../../src/infra/telegram-send.js", () => ({ sendMessageTo, sendToJobsChat: vi.fn(), sendToChat: vi.fn() }));

const { buildExport, exportFundedStartups, EXPORT_DIR, EXPORT_FILE } = await import("../../../src/jobs/funded-export.js");
const { runFundedDigestJob } = await import("../../../src/jobs/funded-digest.js");
import type { FundedStartupRow } from "../../../src/db/funded-startups-schema.js";
import type { FundedDigestDeps } from "../../../src/jobs/funded-digest.js";

const NOW = new Date("2026-12-27T08:00:00.789Z");
const day = (n: number): Date => new Date(NOW.getTime() - n * 24 * 3_600_000);

const row = (over: Partial<FundedStartupRow>): FundedStartupRow => ({
  id: "x", company: "Acme", company_key: "acme", round: "seed", amount_millions: "4.500", currency: "EUR", country: "NL", what_it_does: "Widgets", sector: "ai",
  announced_at: day(1), article_url: "https://a.example/1", article_title: "t", source: "s", verdict: "job_target", reason: "r", first_seen_at: NOW, sent_at: null,
  research: null, research_started_at: null, researched_at: null, research_attempts: 0, research_last_attempt_at: null, outreach_status: null, outreach_at: null, ...over,
});

let root: string;
let oldUmask: number;
beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), "t136-"));
  oldUmask = process.umask(0o077);
});
afterEach(async () => {
  process.umask(oldUmask);
  await rm(root, { recursive: true, force: true });
});

describe("buildExport", () => {
  it("orders job targets first then client leads, newest first, drops skip and rows older than 30 days", () => {
    const out = buildExport([
      row({ company: "OldLead", verdict: "client_lead", announced_at: day(2), article_url: "u1" }),
      row({ company: "Skipped", verdict: "skip", article_url: "u2" }),
      row({ company: "TooOld", announced_at: day(31), article_url: "u3" }),
      row({ company: "NewLead", verdict: "client_lead", announced_at: day(1), article_url: "u4" }),
      row({ company: "OlderTarget", announced_at: day(5), article_url: "u5" }),
      row({ company: "NewTarget", announced_at: day(3), amount_millions: null, article_url: "u6" }),
    ], NOW);
    expect(out.startups.map((s) => s.company)).toEqual(["NewTarget", "OlderTarget", "NewLead", "OldLead"]);
    expect(out.version).toBe(1);
    expect(out.generated_at).toBe("2026-12-27T08:00:00Z");
    expect(out.startups[0]).toEqual({
      company: "NewTarget", round: "seed", amount_millions: null, currency: "EUR", country: "NL", sector: "ai", what_it_does: "Widgets",
      verdict: "job_target", reason: "r", announced_at: day(3).toISOString().replace(/\.\d{3}Z$/, "Z"), article_url: "u6",
    });
    expect(out.startups[1]!.amount_millions).toBe(4.5);
  });
});

describe("exportFundedStartups", () => {
  it("writes the file with folder 755 and file 644 under umask 077, and leaves no temp file", async () => {
    const ok = await exportFundedStartups(async () => [row({})], NOW, root);
    expect(ok).toBe(true);
    const dir = join(root, EXPORT_DIR);
    expect((await stat(dir)).mode & 0o777).toBe(0o755);
    expect((await stat(join(dir, EXPORT_FILE))).mode & 0o777).toBe(0o644);
    expect(await readdir(dir)).toEqual([EXPORT_FILE]);
    expect(JSON.parse(await readFile(join(dir, EXPORT_FILE), "utf8")).startups).toHaveLength(1);
  });

  it("an empty list is a valid file", async () => {
    await exportFundedStartups(async () => [], NOW, root);
    expect(JSON.parse(await readFile(join(root, EXPORT_DIR, EXPORT_FILE), "utf8"))).toEqual({ version: 1, generated_at: "2026-12-27T08:00:00Z", startups: [] });
  });

  it("a failed write is logged not thrown, removes the temp file and keeps the old file", async () => {
    const dir = join(root, EXPORT_DIR);
    await mkdir(join(dir, EXPORT_FILE), { recursive: true }); // rename onto a directory fails
    await expect(exportFundedStartups(async () => [row({})], NOW, root)).resolves.toBe(false);
    expect(await readdir(dir)).toEqual([EXPORT_FILE]);
  });

  it("a failed store read is logged not thrown", async () => {
    await expect(exportFundedStartups(async () => { throw new Error("db down"); }, NOW, root)).resolves.toBe(false);
  });
});

describe("runFundedDigestJob exports", () => {
  const base = (over: Partial<FundedDigestDeps> = {}): FundedDigestDeps => ({
    now: () => NOW,
    readFeeds: async () => ({ articles: [], failures: [] }),
    model: async () => ({ content: JSON.stringify({ items: [] }) }),
    store: {
      seenKeys: async () => new Set(), recentRounds: async () => [], insertRound: async () => true, markSeen: async () => undefined,
      unsentRows: async () => [], markSent: async () => undefined, rowsSince: async () => [],
    },
    isSponsor: () => false,
    send: async () => undefined,
    ...over,
  });

  it("exports after an empty digest", async () => {
    const exportFile = vi.fn(async () => true);
    await runFundedDigestJob(base({ exportFile }));
    expect(exportFile).toHaveBeenCalledTimes(1);
  });

  it("exports after a sent digest", async () => {
    const exportFile = vi.fn(async () => true);
    const send = vi.fn(async () => undefined);
    const d = base({ exportFile, send });
    const store = { ...d.store, unsentRows: async () => [row({})] };
    await runFundedDigestJob({ ...d, store });
    expect(send).toHaveBeenCalledTimes(1);
    expect(exportFile).toHaveBeenCalledTimes(1);
  });

  it("exports when the Telegram send throws, and sends no second digest because of the export", async () => {
    const exportFile = vi.fn(async () => true);
    const send = vi.fn(async () => { throw new Error("telegram down"); });
    await expect(runFundedDigestJob(base({ exportFile, send }))).resolves.toBeNull();
    expect(exportFile).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledTimes(2); // the digest attempt and the failure line, exactly as before T-136
  });

  it("exports after a store failure", async () => {
    const exportFile = vi.fn(async () => true);
    const d = base({ exportFile });
    await runFundedDigestJob({ ...d, store: { ...d.store, seenKeys: async () => { throw new Error("db"); }, unsentRows: async () => { throw new Error("db"); } }, readFeeds: async () => ({ articles: [{ key: "k", title: "Acme raises seed", summary: "", url: "https://x.example/1", source: "s", publishedAt: day(1) }], failures: [] }) });
    expect(exportFile).toHaveBeenCalledTimes(1);
  });

  it("a rejecting export never throws and never sends another message", async () => {
    const send = vi.fn(async () => undefined);
    const exportFile = vi.fn(async () => { throw new Error("boom"); });
    await expect(runFundedDigestJob(base({ exportFile, send }))).resolves.toMatchObject({ kind: "failure" });
    expect(send).toHaveBeenCalledTimes(1);
  });
});
