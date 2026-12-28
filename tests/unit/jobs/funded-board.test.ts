import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BOARD_FILE, BOARD_DAYS, buildBoard, exportBoard } from "../../../src/jobs/funded-board.js";
import { EXPORT_DIR } from "../../../src/jobs/funded-export.js";
import type { FundedStartupRow } from "../../../src/db/funded-startups-schema.js";

const NOW = new Date("2026-12-28T08:00:00.789Z");
const day = (n: number): Date => new Date(NOW.getTime() - n * 24 * 3_600_000);
const row = (over: Partial<FundedStartupRow>): FundedStartupRow => ({
  id: "id-1", company: "Acme", company_key: "acme", round: "seed", amount_millions: "4.500", currency: "EUR", country: "NL", what_it_does: "Widgets", sector: "ai",
  announced_at: day(1), article_url: "https://a.example/1", article_title: "t", source: "s", verdict: "job_target", reason: "r", first_seen_at: NOW, sent_at: null,
  research: null, research_started_at: null, researched_at: null, research_attempts: 0, research_last_attempt_at: null, outreach_status: null, outreach_at: null, ...over,
});

describe("buildBoard", () => {
  it("keeps skipped rows, the id and outreach state, newest first, last 90 days only", () => {
    const b = buildBoard([
      row({ id: "old", announced_at: day(2) }),
      row({ id: "skip", verdict: "skip", announced_at: day(1), outreach_status: "sent" }),
      row({ id: "ancient", announced_at: day(91) }),
      row({ id: "edge", announced_at: day(BOARD_DAYS - 1) }),
    ], NOW);
    expect(b.version).toBe(1);
    expect(b.generated_at).toBe("2026-12-28T08:00:00Z");
    expect(b.startups.map((s) => s.id)).toEqual(["skip", "old", "edge"]);
    expect(b.startups[0]).toMatchObject({ verdict: "skip", outreach_status: "sent", amount_millions: 4.5, dossier: null, announced_at: "2026-12-27T08:00:00Z" });
  });

  it("carries the dossier with its website and strips contact details", () => {
    const brief = {
      company: "Acme", kind: "job", website: { text: "https://acme.example", source: "https://a.example/1" }, builds: { text: "Widgets, mail jane@acme.example or +31 6 1234 5678", source: "https://acme.example" },
      roles: [{ title: "Backend", url: "https://job-boards.greenhouse.io/acme/jobs/4567890123" }, { title: "Ops", url: "https://medium.com/@acme/launch" }], otherRoles: 2, need: null, contact: { text: "CTO", source: "https://acme.example" }, draft: "Hi", researchedAt: "2026-12-28T07:00:00.000Z", complete: true,
    };
    const s = buildBoard([row({ research: brief, researched_at: day(0) })], NOW).startups[0]!;
    expect((s.dossier?.website as { text: string }).text).toBe("https://acme.example");
    expect(s.dossier?.roles).toEqual([{ title: "Backend", url: "https://job-boards.greenhouse.io/acme/jobs/4567890123" }, { title: "Ops", url: "https://medium.com/@acme/launch" }]);
    expect(JSON.stringify(s.dossier?.builds)).not.toMatch(/jane@|@|1234 5678/);
  });
});

describe("scrubbed strings", () => {
  const dossier = (over: object) => buildBoard([row({ research: { company: "Acme", kind: "job", ...over } })], NOW).startups[0]!.dossier!;

  it("keeps the draft's line breaks", () => {
    expect(dossier({ draft: "Hi Jane,\n\nI saw  the round.\nPushkar" }).draft).toBe("Hi Jane,\n\nI saw the round.\nPushkar");
  });

  it("removes an email from a link and keeps job ids and handles", () => {
    const d = dossier({
      news: [{ title: "a", url: "https://x.example/go?to=jane.doe@acme.example&id=4567890123" }, { title: "b", url: "https://x.example/go?to=jane%40acme.example" }, { title: "c", url: "https://medium.com/@acme/launch" }],
    });
    expect((d.news as { url: string }[]).map((n) => n.url)).toEqual(["https://x.example/go?to=&id=4567890123", "https://x.example/go?to=", "https://medium.com/@acme/launch"]);
  });
});

describe("exportBoard", () => {
  let root: string;
  beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "t143-")); });
  afterEach(async () => { await rm(root, { recursive: true, force: true }); });

  it("writes the board file and reads rows of the last 90 days", async () => {
    let asked: Date | null = null;
    const ok = await exportBoard(async (since) => { asked = since; return [row({})]; }, NOW, root);
    expect(ok).toBe(true);
    expect(asked!.getTime()).toBe(NOW.getTime() - BOARD_DAYS * 24 * 3_600_000);
    const file = JSON.parse(await readFile(join(root, EXPORT_DIR, BOARD_FILE), "utf8"));
    expect(file.startups[0].id).toBe("id-1");
  });

  it("never throws when the store fails", async () => {
    expect(await exportBoard(async () => { throw new Error("db down"); }, NOW, root)).toBe(false);
  });
});
