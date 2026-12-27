import { describe, it, expect, vi } from "vitest";

vi.mock("../../../src/infra/telegram-send.js", () => ({ sendMessageTo: vi.fn(async () => undefined), sendToJobsChat: vi.fn(), sendToChat: vi.fn() }));

const { researchRow, runDailyResearch } = await import("../../../src/jobs/funded-research-run.js");
const { handleFundedCallback } = await import("../../../src/jobs/funded-callbacks.js");
const { runFundedDigestJob } = await import("../../../src/jobs/funded-digest.js");
import type { ResearchRunDeps } from "../../../src/jobs/funded-research-run.js";
import type { ResearchStore } from "../../../src/db/funded-research-queries.js";
import type { FundedStartupRow } from "../../../src/db/funded-startups-schema.js";
import type { FundedDigestDeps } from "../../../src/jobs/funded-digest.js";
import { digestKeyboard, parseFundedCallback, renderBrief } from "../../../src/tools/jobhunt/funded-research-format.js";
import { htmlToPage } from "../../../src/tools/jobhunt/funded-research-fetch.js";
import { ARTICLE_HTML, CAREERS_HTML, HOME_HTML } from "../../fixtures/funded-research/pages.js";

const NOW = new Date("2026-12-27T09:20:00Z");
const ID = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const PAGES: Record<string, string> = { "https://news.example/zentrio": ARTICLE_HTML, "https://zentrio.example/": HOME_HTML, "https://zentrio.example/careers": CAREERS_HTML };

function memoryStore(n = 6): ResearchStore & { rows: Map<string, FundedStartupRow>; claims: number } {
  const rows = new Map<string, FundedStartupRow>();
  for (let i = 1; i <= n; i += 1) {
    rows.set(ID(i), { id: ID(i), company: "Zentrio", company_key: "zentrio", article_url: "https://news.example/zentrio", verdict: "job_target", what_it_does: "Route planning", research: null, research_started_at: null, researched_at: null, outreach_status: null, outreach_at: null } as unknown as FundedStartupRow);
  }
  const s = {
    rows, claims: 0,
    async getRow(id: string) { return rows.get(id) ?? null; },
    async claim(id: string, now: Date) {
      const r = rows.get(id)!;
      if (r.research || r.research_started_at) return false;
      r.research_started_at = now; s.claims += 1; return true;
    },
    async save(id: string, brief: unknown, at: Date) { Object.assign(rows.get(id)!, { research: brief, researched_at: at }); },
    async release(id: string) { rows.get(id)!.research_started_at = null; },
    async setOutreach(id: string, status: "sent" | "skipped" | "replied", at: Date) { const r = rows.get(id); if (!r) return false; Object.assign(r, { outreach_status: status, outreach_at: at }); return true; },
  };
  return s;
}

const CLAIMS = { builds: { quote: "Zentrio builds route planning software for city bike couriers." }, need: null, contact: null };
function deps(store = memoryStore(), over: Partial<ResearchRunDeps> = {}): ResearchRunDeps & { modelCalls: number; store: ReturnType<typeof memoryStore> } {
  const d = {
    modelCalls: 0, store, now: () => NOW,
    fetchPage: async (url: string) => (PAGES[url] === undefined ? null : htmlToPage(url, PAGES[url]!)),
    model: async (m: readonly { content: string }[]) => { d.modelCalls += 1; return { content: JSON.stringify(m[0]!.content.includes("CLAIMS") ? CLAIMS : { draft: "Hello Zentrio, I would like to help with your dispatch engine." }) }; },
    ...over,
  };
  return d as never;
}

describe("researchRow", () => {
  it("stores the brief with the row, and a second ask returns it without researching again", async () => {
    const d = deps();
    const first = await researchRow(ID(1), d);
    expect(first.status).toBe("done");
    expect(d.store.rows.get(ID(1))!.research).toMatchObject({ company: "Zentrio", website: { source: "https://news.example/zentrio" } });
    const calls = d.modelCalls;
    expect((await researchRow(ID(1), d)).status).toBe("cached");
    expect(d.modelCalls).toBe(calls);
  });

  it("a double tap runs once: the second concurrent call is busy", async () => {
    const d = deps();
    const [a, b] = await Promise.all([researchRow(ID(1), d), researchRow(ID(1), d)]);
    expect([a.status, b.status].sort()).toEqual(["busy", "done"]);
    expect(d.store.claims).toBe(1);
    expect(d.modelCalls).toBe(2); // one claims call, one draft call, for one run
  });

  it("a failure releases the claim so a later tap can retry, and never throws", async () => {
    let boom = true;
    const d = deps(memoryStore(), { fetchPage: async (u) => { if (boom) throw new Error("net"); return htmlToPage(u, PAGES[u] ?? "<p></p>"); } });
    expect((await researchRow(ID(1), d)).status).toBe("failed");
    expect(d.store.rows.get(ID(1))!.research_started_at).toBeNull();
    boom = false;
    expect((await researchRow(ID(1), d)).status).toBe("done");
  });

  it("an unknown row is missing", async () => expect((await researchRow(ID(9), deps())).status).toBe("missing"));
});

describe("runDailyResearch", () => {
  it("researches at most 3 rows, sends each result with the sent/skipped/replied buttons, and survives a bad row", async () => {
    const store = memoryStore();
    const d = deps(store);
    const realGet = store.getRow.bind(store);
    store.getRow = async (id) => { if (id === ID(1)) throw new Error("db blip"); return realGet(id); };
    const sent: Array<{ html: string; kb: unknown }> = [];
    await runDailyResearch([ID(1), ID(2), ID(3), ID(4), ID(5)], d, async (html, kb) => { sent.push({ html, kb }); });
    expect(sent).toHaveLength(2); // ID(1) failed, ID(2) and ID(3) ran, ID(4) and ID(5) are past the cap of 3
    expect(store.rows.get(ID(4))!.research).toBeNull();
    expect(JSON.stringify(sent[0]!.kb)).toContain(`fr:p:${ID(2)}`);
    expect(sent[0]!.html).toContain("Zentrio");
  });
  it("a send that throws does not stop the next row", async () => {
    const d = deps();
    const send = vi.fn().mockRejectedValueOnce(new Error("telegram")).mockResolvedValue(undefined);
    await expect(runDailyResearch([ID(1), ID(2)], d, send)).resolves.toBeUndefined();
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe("the digest job and research", () => {
  const baseDeps = (over: Partial<FundedDigestDeps>): FundedDigestDeps => ({
    now: () => NOW, readFeeds: async () => ({ articles: [], failures: [] }), model: async () => ({ content: "{}" }), isSponsor: () => false, send: async () => undefined,
    store: { seenKeys: async () => new Set(), recentRounds: async () => [], insertRound: async () => true, markSeen: async () => undefined, markSent: async () => undefined, rowsSince: async () => [],
      unsentRows: async () => [{ id: ID(1), company: "Zentrio", company_key: "zentrio", round: "seed", amount_millions: "6", currency: "EUR", country: "NL", what_it_does: "x", sector: "ai", announced_at: new Date("2026-12-26T10:00:00Z"), article_url: "https://news.example/zentrio", article_title: "Zentrio raises", source: "s", verdict: "job_target", reason: "r", first_seen_at: NOW, sent_at: null } as FundedStartupRow] },
    ...over,
  });

  it("the digest carries one Research button per row, and research runs only after the digest was sent", async () => {
    const order: string[] = [];
    const sent: Array<{ text: string; kb: unknown }> = [];
    const r = await runFundedDigestJob(baseDeps({
      send: async (text, kb) => { order.push("send"); sent.push({ text, kb }); },
      research: async (ids) => { order.push(`research:${ids.join(",")}`); },
    }));
    expect(r?.kind).toBe("digest");
    expect(order).toEqual(["send", `research:${ID(1)}`]);
    expect(sent[0]!.kb).toEqual(digestKeyboard([{ id: ID(1), company: "Zentrio" }]));
  });
  it("a research crash neither breaks nor repeats the digest", async () => {
    const send = vi.fn(async () => undefined);
    const r = await runFundedDigestJob(baseDeps({ send, research: async () => { throw new Error("boom"); } }));
    expect(r?.kind).toBe("digest");
    expect(send).toHaveBeenCalledTimes(1);
  });
  it("an empty day starts no research", async () => {
    const research = vi.fn(async () => undefined);
    const d = baseDeps({ research });
    await runFundedDigestJob({ ...d, store: { ...d.store, unsentRows: async () => [] } });
    expect(research).not.toHaveBeenCalled();
  });
});

describe("handleFundedCallback", () => {
  const ctx = (data: string, from = 42, chatType = "private", chatId = 42) => ({
    callbackQuery: { data }, from: { id: from }, chat: { type: chatType, id: chatId }, answerCallbackQuery: vi.fn(async () => undefined), reply: vi.fn(async (_text: string, _other?: unknown) => undefined),
  });
  const cbDeps = (d = deps()) => ({ research: () => d, setOutreach: d.store.setOutreach.bind(d.store), d });

  it("leaves other payloads to the next handler", async () => expect(await handleFundedCallback(ctx("jh:x") as never, "42", cbDeps())).toBe(false));

  it("refuses anyone but the founder in his own chat, and researches nothing", async () => {
    const c = cbDeps();
    for (const x of [ctx(`fr:r:${ID(1)}`, 99), ctx(`fr:r:${ID(1)}`, 42, "group", -100)]) {
      expect(await handleFundedCallback(x as never, "42", c)).toBe(true);
      expect(x.answerCallbackQuery).toHaveBeenCalledWith({ text: "Only the founder can use this." });
      expect(x.reply).not.toHaveBeenCalled();
    }
    expect(c.d.modelCalls).toBe(0);
    expect(c.d.store.claims).toBe(0);
  });

  it("a founder Research tap replies once with the brief; a second tap shows it again without researching", async () => {
    const c = cbDeps();
    const a = ctx(`fr:r:${ID(1)}`);
    await handleFundedCallback(a as never, "42", c);
    expect(a.reply).toHaveBeenCalledTimes(1);
    expect(String(a.reply.mock.calls[0]![0])).toContain("Zentrio");
    const calls = c.d.modelCalls;
    await handleFundedCallback(ctx(`fr:r:${ID(1)}`) as never, "42", c);
    expect(c.d.modelCalls).toBe(calls);
  });

  it("two simultaneous taps research once", async () => {
    const c = cbDeps();
    const [a, b] = [ctx(`fr:r:${ID(2)}`), ctx(`fr:r:${ID(2)}`)];
    await Promise.all([handleFundedCallback(a as never, "42", c), handleFundedCallback(b as never, "42", c)]);
    expect(c.d.store.claims).toBe(1);
    expect([a, b].map((x) => String(x.reply.mock.calls[0]![0])).some((t) => t.startsWith("Already researching"))).toBe(true);
  });

  it.each([["s", "sent"], ["k", "skipped"], ["p", "replied"]] as const)("one tap %s records %s", async (k, status) => {
    const c = cbDeps();
    await handleFundedCallback(ctx(`fr:${k}:${ID(1)}`) as never, "42", c);
    expect(c.d.store.rows.get(ID(1))).toMatchObject({ outreach_status: status });
  });

  it("a malformed payload is refused without touching the store", async () => {
    const c = cbDeps();
    for (const bad of ["fr:r:not-a-uuid", "fr:x:" + ID(1), `fr:r:${ID(1)}:extra`, "fr:r:"]) {
      const x = ctx(bad);
      expect(await handleFundedCallback(x as never, "42", c)).toBe(true);
      expect(x.answerCallbackQuery).toHaveBeenCalledWith({ text: "That button is out of date." });
    }
    expect(c.d.store.claims).toBe(0);
  });
});

describe("format", () => {
  it("round-trips callback data and keeps it under Telegram's 64 bytes", () => {
    expect(parseFundedCallback(`fr:r:${ID(1)}`)).toEqual({ action: "research", id: ID(1) });
    expect(digestKeyboard([{ id: ID(1), company: "A".repeat(80) }])[0]![0]!.callback_data.length).toBeLessThanOrEqual(64);
  });
  it("renders 'not found' for everything missing and escapes company names", () => {
    const html = renderBrief({ company: "Bloom & <Wild>", kind: "client", website: null, builds: null, roles: [], need: null, contact: null, draft: null, researchedAt: NOW.toISOString() });
    expect(html).toContain("Bloom &amp; &lt;Wild&gt;");
    expect(html.match(/not found/g)).toHaveLength(6);
  });
  it("stays under one Telegram message at the maximum size", () => {
    const c = { text: "x".repeat(240), source: "https://a.example/" + "p".repeat(300), quote: "q" };
    const html = renderBrief({ company: "Z", kind: "job", website: c, builds: c, roles: Array(5).fill({ title: "T".repeat(120), url: "https://a.example/" + "j".repeat(300) }), need: c, contact: c, draft: "word ".repeat(80), researchedAt: "" });
    expect(html.length).toBeLessThan(4096);
  });
});
