/** /startup <company> (T-142): founder only, dossier for a researched row, Research button for an unresearched one, lookup row with verdict skip for a new name. */
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { BrowseStore } from "../../../src/db/funded-browse-queries.js";
import type { FundedStartupRow } from "../../../src/db/funded-startups-schema.js";

vi.mock("../../../src/infra/logger.js", () => ({ childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }), logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) } }));
const { handleStartup, startupReply } = await import("../../../src/jobs/startup-command.js");

const OWNER = 6_000_001;
const NOW = new Date("2026-12-28T12:00:00Z");
const ID = "11111111-2222-4333-8444-555555555555";
const BRIEF = { company: "Zentrio", kind: "job", website: { text: "zentrio.example", source: "https://zentrio.example" }, builds: { text: "Route planning", source: "https://zentrio.example" }, roles: [], need: null, contact: null, draft: "Hi, I build planners.", researchedAt: "2026-12-28T10:00:00Z", complete: true };
const row = (over: Partial<FundedStartupRow> = {}): FundedStartupRow => ({
  id: ID, company: "Zentrio", company_key: "zentrio", round: "seed", amount_millions: "4.500", currency: "EUR", country: "NL", what_it_does: "Route planning", sector: "software",
  announced_at: new Date("2026-12-20T00:00:00Z"), article_url: "https://news.example/z", article_title: "t", source: "feed", verdict: "job_target", reason: "r",
  first_seen_at: NOW, sent_at: null, research: null, research_started_at: null, researched_at: null, research_attempts: 0, research_last_attempt_at: null, outreach_status: null, outreach_at: null, ...over,
}) as FundedStartupRow;

function store(found: FundedStartupRow[]): BrowseStore & { insertLookup: ReturnType<typeof vi.fn> } {
  return { browse: async () => [], findByName: vi.fn(async () => found), insertLookup: vi.fn(async (name: string) => row({ company: name, verdict: "skip", source: "lookup" })) };
}
async function ask(match: string, s: BrowseStore, from = OWNER, chat = { id: OWNER, type: "private" }) {
  const reply = vi.fn(async (..._a: unknown[]) => ({ message_id: 1 }));
  await handleStartup({ chat, from: { id: from }, match, reply } as never, String(OWNER), s, () => NOW);
  return reply;
}
beforeEach(() => vi.stubEnv("JOBHUNT_CHAT_ID", "-5000001"));

describe("/startup", () => {
  it("answers a researched company with its dossier and the outreach buttons", async () => {
    const reply = await ask("zentrio", store([row({ research: BRIEF })]));
    const [html, opts] = reply.mock.calls[0] as [string, { reply_markup: { inline_keyboard: Array<Array<{ callback_data: string }>> } }];
    expect(html).toContain("Route planning");
    expect(html).toContain("Hi, I build planners.");
    expect(opts.reply_markup.inline_keyboard[0]?.map((b) => b.callback_data)).toEqual([`fr:s:${ID}`, `fr:k:${ID}`, `fr:p:${ID}`]);
  });

  it("answers an unresearched company with what is known and a Research button", async () => {
    const reply = await ask("Zentrio", store([row()]));
    const [html, opts] = reply.mock.calls[0] as [string, { reply_markup: { inline_keyboard: Array<Array<{ callback_data: string }>> } }];
    expect(html).toContain("No dossier yet");
    expect(opts.reply_markup.inline_keyboard).toEqual([[{ text: "Research", callback_data: `fr:r:${ID}` }]]);
  });

  it("stores an unknown company as a lookup with no research button", async () => {
    const s = store([]);
    const reply = await ask("  Brand   New <b>Co ", s);
    expect(s.insertLookup).toHaveBeenCalledWith("Brand New <b>Co", NOW);
    const [html, opts] = reply.mock.calls[0] as [string, { reply_markup?: unknown }];
    expect(html).toContain("Brand New &lt;b&gt;Co");
    expect(html).toContain("skipped, never exported");
    expect(opts.reply_markup).toBeUndefined();
  });

  it("names the other matches, and escapes the company name", () => {
    expect(startupReply(row(), [row({ company: "Zentrio & Co" })]).html).toContain("Also matches: Zentrio &amp; Co");
    expect(startupReply(row({ source: "lookup", article_url: "lookup:z", verdict: "skip" }), []).keyboard).toEqual([]);
  });

  it("asks for a name, and refuses anyone but the founder", async () => {
    const s = store([row()]);
    expect(String((await ask("  ", s)).mock.calls[0]?.[0])).toContain("company name");
    expect(String((await ask("zentrio", s, 42, { id: 42, type: "private" })).mock.calls[0]?.[0])).toContain("Only the founder");
    expect(s.findByName).not.toHaveBeenCalled();
    expect(s.insertLookup).not.toHaveBeenCalled();
  });

  it("says so when the lookup fails", async () => {
    const s = store([]);
    s.findByName = vi.fn(async () => { throw new Error("db down"); });
    expect(String((await ask("zentrio", s)).mock.calls[0]?.[0])).toContain("Could not look that up");
  });
});
