import { describe, it, expect, vi } from "vitest";

const sendMessageTo = vi.fn(async () => undefined);
const sendToJobsChat = vi.fn(async () => undefined);
vi.mock("../../../src/infra/telegram-send.js", () => ({ sendMessageTo, sendToJobsChat, sendToChat: vi.fn() }));

const { runFundedDigest, runFundedDigestJob, realFundedDigestDeps } = await import("../../../src/jobs/funded-digest.js");
import type { FundedDigestDeps } from "../../../src/jobs/funded-digest.js";
import type { FundedStore } from "../../../src/db/funded-startups-queries.js";
import type { FundedStartupRow } from "../../../src/db/funded-startups-schema.js";
import type { FeedArticle } from "../../../src/tools/jobhunt/funded-feeds.js";

const NOW = new Date("2026-12-27T08:00:00Z");

function memoryStore(): FundedStore & { rows: FundedStartupRow[]; seen: Set<string> } {
  const rows: FundedStartupRow[] = [];
  const seen = new Set<string>();
  return {
    rows, seen,
    async seenKeys(keys) { return new Set(keys.filter((k) => seen.has(k))); },
    async recentRounds(keys, since) { return rows.filter((r) => keys.includes(r.company_key) && r.announced_at >= since); },
    async insertRound(r) {
      if (rows.some((x) => x.article_url === r.article_url)) return false;
      rows.push({ id: `id${rows.length}`, first_seen_at: NOW, sent_at: null, round: null, amount_millions: null, currency: null, country: null, what_it_does: null, sector: null, ...r } as FundedStartupRow);
      return true;
    },
    async markSeen(es) { es.forEach((e) => seen.add(e.key)); },
    async unsentRows(since) { return rows.filter((r) => !r.sent_at && r.verdict !== "skip" && r.announced_at >= since); },
    async markSent(ids, at) { rows.forEach((r) => { if (ids.includes(r.id)) r.sent_at = at; }); },
    async rowsSince(since) { return rows.filter((r) => r.announced_at >= since); },
  };
}

const article = (title: string, source: string, n: number, summary = ""): FeedArticle => ({
  key: `${title}|${source}`.toLowerCase().replace(/\W/g, "") + n, title, summary, url: `https://${source}.example/${n}`, source, publishedAt: new Date("2026-12-26T10:00:00Z"),
});
const item = (over: Record<string, unknown>) => ({ id: 1, kind: "funding_round", company: null, amount_millions: null, currency: null, round: null, country: null, what_it_does: null, sector: null, announced_date: null, ...over });

function deps(over: Partial<FundedDigestDeps> & { articles?: FeedArticle[] } = {}): FundedDigestDeps & { sent: string[]; store: ReturnType<typeof memoryStore> } {
  const store = memoryStore();
  const sent: string[] = [];
  return {
    now: () => NOW,
    readFeeds: async () => ({ articles: over.articles ?? [], failures: [] }),
    model: async () => ({ content: JSON.stringify({ items: [] }) }),
    store,
    isSponsor: () => false,
    send: async (t: string) => { sent.push(t); },
    ...over,
    sent,
  } as never;
}

const DEEPLOY = { company: "Deeploy", amount_millions: 4.5, currency: "EUR", round: "seed", country: "NL", sector: "ai", what_it_does: "MLOps platform for regulated teams" };

describe("runFundedDigest", () => {
  it("the same round from three sites is one row, sent once, with its first article URL", async () => {
    const articles = [
      article("Deeploy raises €4.5m seed round", "eu", 1, "Utrecht-based Deeploy"),
      article("Utrecht's Deeploy secures €4.5M in seed funding", "canals", 2, "Deeploy"),
      article("Dutch MLOps startup Deeploy closes €4.5 million seed", "tech", 3, "Deeploy"),
    ];
    const d = deps({ articles, model: async () => ({ content: JSON.stringify({ items: [item({ id: 1, ...DEEPLOY }), item({ id: 2, ...DEEPLOY }), item({ id: 3, ...DEEPLOY })] }) }) });
    const r = await runFundedDigest(d);
    expect(d.store.rows).toHaveLength(1);
    expect(d.store.rows[0]).toMatchObject({ company: "Deeploy", verdict: "job_target", article_url: "https://eu.example/1" });
    expect(r).toMatchObject({ kind: "digest", sentRows: 1, newRows: 1 });
    expect(d.sent).toHaveLength(1);
    expect(d.sent[0]).toContain("Deeploy");
    expect(d.sent[0]).toContain("€4.5M · seed · Netherlands");
    expect(d.store.rows[0]!.sent_at).toEqual(NOW);
    expect(d.store.seen.size).toBe(3);
  });

  it("a headline that omits the round does not hide it: the other site's round name reaches the scoring", async () => {
    const articles = [article("Deeploy raises €4.5m to give cloud AI less work", "eu", 1, "Deeploy"), article("Deeploy raises €4.5M seed", "canals", 2, "Deeploy")];
    const d = deps({ articles, model: async () => ({ content: JSON.stringify({ items: [item({ id: 1, ...DEEPLOY, round: "seed", country: null }), item({ id: 2, ...DEEPLOY, round: "seed", country: null })] }) }) });
    await runFundedDigest(d);
    expect(d.store.rows).toHaveLength(1);
    expect(d.store.rows[0]).toMatchObject({ round: "seed", verdict: "client_lead", article_url: "https://eu.example/1" });
  });

  it("never sends a row twice, and a day with nothing new sends one line", async () => {
    const articles = [article("Deeploy raises €4.5m seed round", "eu", 1, "Deeploy")];
    const d = deps({ articles, model: async () => ({ content: JSON.stringify({ items: [item({ id: 1, ...DEEPLOY })] }) }) });
    await runFundedDigest(d);
    const second = await runFundedDigest(d);
    expect(second.kind).toBe("empty");
    expect(d.sent).toHaveLength(2);
    expect(d.sent[1]).toBe("No new funded startups worth your attention today.");
  });

  it("a later round of the same company is a new row", async () => {
    const d = deps({
      articles: [article("Deeploy raises €20m Series A", "eu", 9, "Deeploy")],
      model: async () => ({ content: JSON.stringify({ items: [item({ id: 1, ...DEEPLOY, round: "series-a", amount_millions: 20 })] }) }),
    });
    await d.store.insertRound({ company: "Deeploy", company_key: "deeploy", round: "seed", amount_millions: "4.5", currency: "EUR", announced_at: new Date("2026-11-20"), article_url: "https://old.example/1", article_title: "old", source: "x", verdict: "job_target", reason: "r" });
    await runFundedDigest(d);
    expect(d.store.rows).toHaveLength(2);
  });

  it("a failed send leaves rows unsent and the next run retries them", async () => {
    const articles = [article("Deeploy raises €4.5m seed round", "eu", 1, "Deeploy")];
    let fail = true;
    const d = deps({ articles, model: async () => ({ content: JSON.stringify({ items: [item({ id: 1, ...DEEPLOY })] }) }) });
    const realSend = d.send;
    const flaky = { ...d, send: async (t: string) => { if (fail) throw new Error("telegram 502"); await realSend(t); } };
    await expect(runFundedDigest(flaky)).rejects.toThrow("telegram 502");
    expect(d.store.rows[0]!.sent_at).toBeNull();
    fail = false;
    const retry = await runFundedDigest(flaky);
    expect(retry).toMatchObject({ kind: "digest", sentRows: 1 });
    expect(d.store.rows[0]!.sent_at).toEqual(NOW);
  });

  it("marks rows sent only after the send resolved", async () => {
    const d = deps({ articles: [article("Deeploy raises €4.5m seed round", "eu", 1, "Deeploy")], model: async () => ({ content: JSON.stringify({ items: [item({ id: 1, ...DEEPLOY })] }) }) });
    let sentAtDuringSend: Date | null | undefined;
    await runFundedDigest({ ...d, send: async () => { sentAtDuringSend = d.store.rows[0]!.sent_at; } });
    expect(sentAtDuringSend).toBeNull();
    expect(d.store.rows[0]!.sent_at).not.toBeNull();
  });

  it("when only some batches fail, a quiet day says so instead of claiming nothing was found", async () => {
    const articles = Array.from({ length: 7 }, (_, i) => article(`Startup${i} raises funding`, "eu", i));
    let call = 0;
    const model = async () => {
      call += 1;
      if (call === 1) throw new Error("overloaded");
      return { content: JSON.stringify({ items: [item({ id: 1, kind: "other" })] }) };
    };
    const d = deps({ articles, model });
    expect((await runFundedDigest(d)).kind).toBe("empty");
    expect(d.sent[0]).toContain("1 of 2 article batches could not be read");
    expect(d.store.seen.size).toBe(1);
  });

  it("a failed model batch is not marked seen, so the next run retries it, and the founder hears the cause", async () => {
    const articles = [article("Deeploy raises €4.5m seed round", "eu", 1, "Deeploy")];
    const d = deps({ articles, model: async () => { throw new Error("503 all models busy"); } });
    const r = await runFundedDigest(d);
    expect(d.store.seen.size).toBe(0);
    expect(r.kind).toBe("failure");
    expect(d.sent[0]).toContain("503 all models busy");
    const ok = deps({ articles, store: d.store, model: async () => ({ content: JSON.stringify({ items: [item({ id: 1, ...DEEPLOY })] }) }) });
    expect((await runFundedDigest(ok)).kind).toBe("digest");
  });

  it("every feed failing sends one line naming the cause", async () => {
    const d = deps({ readFeeds: async () => ({ articles: [], failures: [{ feed: "EU-Startups", cause: "HTTP 403" }, { feed: "Tech.eu", cause: "timeout" }] }) });
    const r = await runFundedDigest(d);
    expect(r.kind).toBe("failure");
    expect(d.sent).toHaveLength(1);
    expect(d.sent[0]).toContain("EU-Startups: HTTP 403");
  });

  it("does not dump old news: articles outside the recency window never reach the model", async () => {
    const old: FeedArticle = { ...article("Old Co raises $5m seed", "eu", 5, "Old Co"), publishedAt: new Date("2026-11-01T10:00:00Z") };
    const model = vi.fn(async () => ({ content: JSON.stringify({ items: [] }) }));
    const d = deps({ articles: [old], model });
    await runFundedDigest(d);
    expect(model).not.toHaveBeenCalled();
  });

  it("skipped rows are stored but never sent", async () => {
    const d = deps({
      articles: [article("BigCo raises $300m Series D", "eu", 1, "BigCo")],
      model: async () => ({ content: JSON.stringify({ items: [item({ id: 1, company: "BigCo", amount_millions: 300, currency: "USD", round: "series-c-plus", country: null, sector: "ai" })] }) }),
    });
    const r = await runFundedDigest(d);
    expect(d.store.rows[0]!.verdict).toBe("skip");
    expect(r.kind).toBe("empty");
  });

  it("job target via the IND register", async () => {
    const d = deps({
      isSponsor: (c) => c === "Acme",
      articles: [article("Acme raises $9m Series B", "eu", 1, "Acme")],
      model: async () => ({ content: JSON.stringify({ items: [item({ id: 1, company: "Acme", amount_millions: 9, currency: "USD", round: "series-b", sector: "software" })] }) }),
    });
    await runFundedDigest(d);
    expect(d.store.rows[0]).toMatchObject({ verdict: "job_target" });
  });
});

describe("runFundedDigestJob", () => {
  it("never throws; a store failure still reaches the founder as one line", async () => {
    const d = deps({ articles: [article("A raises $5m seed", "eu", 1)] });
    d.store.seenKeys = async () => { throw new Error("db down"); };
    const r = await runFundedDigestJob(d);
    expect(r).toBeNull();
    expect(d.sent[0]).toContain("db down");
  });
});

describe("realFundedDigestDeps", () => {
  it("sends the cron's digest to the jobs group, with no link preview", async () => {
    const kb = [[{ text: "Research", callback_data: "fr:r:1" }]];
    await realFundedDigestDeps().send("<b>hi</b>", kb);
    expect(sendToJobsChat).toHaveBeenCalledWith("<b>hi</b>", "HTML", kb, { linkPreview: false });
    expect(sendMessageTo).not.toHaveBeenCalled();
  });

  it("sends to the founder's own chat when he asked there", async () => {
    sendToJobsChat.mockClear();
    await realFundedDigestDeps("founder").send("<b>hi</b>");
    const [chat, text, opts] = sendMessageTo.mock.calls[0] as unknown as [string, string, Record<string, unknown>];
    expect(String(chat)).toBe(String((await import("../../../src/core/config.js")).env.TELEGRAM_CHAT_ID));
    expect(text).toBe("<b>hi</b>");
    expect(opts).toMatchObject({ parse_mode: "HTML", link_preview_options: { is_disabled: true } });
    expect(sendToJobsChat).not.toHaveBeenCalled();
  });
});
