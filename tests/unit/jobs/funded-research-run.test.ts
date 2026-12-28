import { describe, it, expect, vi } from "vitest";

vi.mock("../../../src/infra/telegram-send.js", () => ({ jobsChatId: () => process.env["JOBHUNT_CHAT_ID"] ?? "42", sendMessageTo: vi.fn(async () => undefined), sendToJobsChat: vi.fn(), sendToChat: vi.fn() }));

const { researchRow, runDailyResearch, runFundedWeeklySummary } = await import("../../../src/jobs/funded-research-run.js");
const { handleFundedCallback } = await import("../../../src/jobs/funded-callbacks.js");
const { runFundedDigestJob } = await import("../../../src/jobs/funded-digest.js");
import type { ResearchRunDeps } from "../../../src/jobs/funded-research-run.js";
import type { ResearchStore } from "../../../src/db/funded-research-queries.js";
import type { FundedStartupRow } from "../../../src/db/funded-startups-schema.js";
import type { FundedDigestDeps } from "../../../src/jobs/funded-digest.js";
import { weeklyCounts, renderWeekly } from "../../../src/tools/jobhunt/funded-research-format.js";
import { digestKeyboard, parseFundedCallback, renderBrief } from "../../../src/tools/jobhunt/funded-research-format.js";
import { FACT_KINDS } from "../../../src/tools/jobhunt/funded-facts.js";
import { htmlToPage } from "../../../src/tools/jobhunt/funded-research-fetch.js";
import { ARTICLE_HTML, CAREERS_HTML, HOME_HTML } from "../../fixtures/funded-research/pages.js";

const NOW = new Date("2026-12-27T09:20:00Z");
const ID = (n: number) => `00000000-0000-4000-8000-00000000000${n}`;
const PAGES: Record<string, string> = { "https://news.example/zentrio": ARTICLE_HTML, "https://zentrio.example/": HOME_HTML, "https://zentrio.example/careers": CAREERS_HTML };

const open = (r: FundedStartupRow): boolean => (r.research as { v?: number } | null)?.v !== 2;
function memoryStore(n = 6): ResearchStore & { rows: Map<string, FundedStartupRow>; claims: number } {
  const rows = new Map<string, FundedStartupRow>();
  for (let i = 1; i <= n; i += 1) {
    rows.set(ID(i), { id: ID(i), company: "Zentrio", company_key: "zentrio", article_url: "https://news.example/zentrio", verdict: "job_target", what_it_does: "Route planning", country: "NL", round: "seed", sector: "ai", reason: "old reason", research: null, research_started_at: null, researched_at: null, research_attempts: 0, research_last_attempt_at: null, sent_at: NOW, outreach_status: null, outreach_at: null } as unknown as FundedStartupRow);
  }
  const s = {
    rows, claims: 0,
    async getRow(id: string) { return rows.get(id) ?? null; },
    async claim(id: string, now: Date, by: "daily" | "tap") {
      const r = rows.get(id)!;
      if (!open(r) || r.research_started_at) return false;
      r.research_started_at = now; r.research_last_attempt_at = now; if (by === "daily") r.research_attempts += 1; s.claims += 1; return true;
    },
    async save(id: string, brief: unknown, at: Date) { Object.assign(rows.get(id)!, { research: brief, researched_at: at }); },
    async release(id: string) { rows.get(id)!.research_started_at = null; },
    async retryCandidates(now: Date, limit: number) {
      // The same rules and order as the SQL: never-tried rows come first, and that includes today's own digest rows.
      const last = (r: FundedStartupRow): number => r.research_last_attempt_at?.getTime() ?? 0;
      return [...rows.values()].filter((r) => open(r) && !r.outreach_status && r.verdict !== "skip" && r.research_attempts < 3 && now.getTime() - last(r) >= 20 * 3_600_000)
        .sort((a, b) => last(a) - last(b)).slice(0, limit).map((r) => r.id);
    },
    async setCountry(id: string, change: { country: string; verdict: FundedStartupRow["verdict"]; reason: string }) { Object.assign(rows.get(id)!, change); },
    async activeSince() { return [...rows.values()]; },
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
    const first = await researchRow(ID(1), d, "tap");
    expect(first.status).toBe("done");
    expect(d.store.rows.get(ID(1))!.research).toMatchObject({ company: "Zentrio", website: { source: "https://news.example/zentrio" } });
    const calls = d.modelCalls;
    expect((await researchRow(ID(1), d, "tap")).status).toBe("cached");
    expect(d.modelCalls).toBe(calls);
  });

  it("a double tap runs once: the second concurrent call is busy", async () => {
    const d = deps();
    const [a, b] = await Promise.all([researchRow(ID(1), d, "tap"), researchRow(ID(1), d, "tap")]);
    expect([a.status, b.status].sort()).toEqual(["busy", "done"]);
    expect(d.store.claims).toBe(1);
    expect(d.modelCalls).toBe(2); // one claims call, one draft call, for one run
  });

  it("a failure releases the claim so a later tap can retry, and never throws", async () => {
    let boom = true;
    const d = deps(memoryStore(), { fetchPage: async (u) => { if (boom) throw new Error("net"); return htmlToPage(u, PAGES[u] ?? "<p></p>"); } });
    expect((await researchRow(ID(1), d, "tap")).status).toBe("failed");
    expect(d.store.rows.get(ID(1))!.research_started_at).toBeNull();
    boom = false;
    expect((await researchRow(ID(1), d, "tap")).status).toBe("done");
  });

  it("a brief of the old shape is researched again; the current shape is not", async () => {
    const d = deps();
    d.store.rows.get(ID(1))!.research = { company: "Zentrio", complete: true };
    expect((await researchRow(ID(1), d, "tap")).status).toBe("done");
    expect(d.store.rows.get(ID(1))!.research).toMatchObject({ v: 2 });
    expect((await researchRow(ID(1), d, "tap")).status).toBe("cached");
  });

  const located = (city: string, verdict: string, country: string | null = null) => {
    const store = memoryStore();
    Object.assign(store.rows.get(ID(1))!, { country, verdict });
    const quote = `Zentrio is based in ${city} and plans to grow.`;
    return deps(store, {
      fetchPage: async (u) => (PAGES[u] === undefined ? null : htmlToPage(u, `${PAGES[u]}<p>${quote}</p>`)),
      model: async (m) => ({ content: JSON.stringify(m[0]!.content.includes("CLAIMS") ? { ...CLAIMS, facts: [{ kind: "location", quote }] } : { draft: "Hello Zentrio, could we talk?" }) }),
    });
  };
  it("a row without a country gets the one its site states, and is scored again before the draft", async () => {
    const d = located("Amsterdam", "client_lead");
    const out = await researchRow(ID(1), d, "daily");
    expect(out).toMatchObject({ status: "done", brief: { country: "NL", kind: "job" } });
    expect(d.store.rows.get(ID(1))).toMatchObject({ country: "NL", verdict: "job_target" });
    expect(d.store.rows.get(ID(1))!.reason).not.toBe("old reason");
  });
  it("a known country is never replaced, and a lead never drops to skip", async () => {
    const known = located("Berlin", "job_target", "NL");
    await researchRow(ID(1), known, "daily");
    expect(known.store.rows.get(ID(1))).toMatchObject({ country: "NL", verdict: "job_target", reason: "old reason" });
    const kept = located("Berlin", "client_lead");
    Object.assign(kept.store.rows.get(ID(1))!, { sector: "other", round: "series-c" });
    await researchRow(ID(1), kept, "daily");
    expect(kept.store.rows.get(ID(1))).toMatchObject({ country: "DE", verdict: "client_lead", reason: "old reason" });
  });

  it("an unknown row is missing", async () => expect((await researchRow(ID(9), deps(), "tap")).status).toBe("missing"));
});

describe("runDailyResearch", () => {
  it("researches the first 8 rows, then the ones past them in the spare slots, sends the first 3 with the sent/skipped/replied buttons, stores the rest, and survives a bad row", async () => {
    const store = memoryStore(9);
    const d = deps(store);
    const realGet = store.getRow.bind(store);
    store.getRow = async (id) => { if (id === ID(1)) throw new Error("db blip"); return realGet(id); };
    const sent: Array<{ html: string; kb: unknown }> = [];
    const made = await runDailyResearch([1, 2, 3, 4, 5, 6, 7, 8, 9].map(ID), d, async (html, kb) => { sent.push({ html, kb }); });
    expect(made).toBe(8); // ID(1) failed; ID(9) is past the first 8 and took a spare slot
    expect(sent).toHaveLength(3);
    expect(JSON.stringify(sent[0]!.kb)).toContain(`fr:p:${ID(2)}`);
    expect(store.rows.get(ID(8))!.research).toMatchObject({ v: 2 });
    expect(store.rows.get(ID(9))!.research).toMatchObject({ v: 2 });
    expect(sent[0]!.html).toContain("Zentrio");
  });
  it("a send that throws does not stop the next row", async () => {
    const d = deps(memoryStore(2));
    const send = vi.fn().mockRejectedValueOnce(new Error("telegram")).mockResolvedValue(undefined);
    await expect(runDailyResearch([ID(1), ID(2)], d, send)).resolves.toBe(2);
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe("an incomplete brief is sent but not stored as final", () => {
  const down = (store = memoryStore()) => deps(store, { model: async () => { throw new Error("chain down"); } });
  it("the first tap gets the brief, nothing is stored, the claim is released, and the next tap researches again", async () => {
    const d = down();
    const first = await researchRow(ID(1), d, "tap");
    expect(first).toMatchObject({ status: "done", brief: { complete: false } });
    expect(d.store.rows.get(ID(1))!.research).toBeNull();
    expect(d.store.rows.get(ID(1))!.research_started_at).toBeNull();
    expect((await researchRow(ID(1), d, "tap")).status).toBe("done");
    expect(d.store.claims).toBe(2);
  });
  it("daily: a full digest still leaves 3 slots for older rows, and today's own rows never use them up", async () => {
    const store = memoryStore(9);
    for (let i = 10; i <= 13; i += 1) store.rows.set(`fresh-${i}`, { ...store.rows.get(ID(9))!, id: `fresh-${i}` });
    const d = down(store);
    const hoursAgo = (h: number): Date => new Date(NOW.getTime() - h * 3_600_000);
    Object.assign(store.rows.get(ID(1))!, { research_attempts: 1, research_last_attempt_at: hoursAgo(26) });
    Object.assign(store.rows.get(ID(2))!, { research_attempts: 1, research_last_attempt_at: hoursAgo(25) });
    Object.assign(store.rows.get(ID(3))!, { research_attempts: 3, research_last_attempt_at: hoursAgo(99) });
    Object.assign(store.rows.get(ID(4))!, { research_attempts: 1, research_last_attempt_at: hoursAgo(2) });
    const tried: string[] = [];
    const spy = store.claim.bind(store);
    store.claim = async (id, now, by) => { tried.push(id); return spy(id, now, by); };
    const fresh = [ID(5), ID(6), ID(7), ID(8), ID(9), "fresh-10", "fresh-11", "fresh-12"];
    await runDailyResearch(fresh, d, async () => undefined);
    // 8 fresh, then "fresh-13" (never tried), ID(1), ID(2). ID(3) is out of attempts, ID(4) was tried too recently.
    expect(tried).toEqual([...fresh, "fresh-13", ID(1), ID(2)]);
  });
  it("a retry that is still empty sends nothing again; a first empty attempt is sent", async () => {
    const store = memoryStore();
    const d = deps(store, { fetchPage: async () => "refused" });
    Object.assign(store.rows.get(ID(1))!, { research_attempts: 1, research_last_attempt_at: new Date(NOW.getTime() - 25 * 3_600_000) });
    const sent: string[] = [];
    await runDailyResearch([ID(2)], d, async (h) => { sent.push(h); });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("could not be read");
    await runDailyResearch([], d, async (h) => { sent.push(h); });
    expect(store.rows.get(ID(1))!.research_attempts).toBe(2); // the retry ran
    expect(sent).toHaveLength(1); // and said nothing
  });
  it("a retry whose facts come from the article alone (no company site) is sent and stored", async () => {
    const store = memoryStore(1);
    const d = deps(store, { fetchPage: async (u) => (u === "https://news.example/zentrio" ? htmlToPage(u, "<p>Zentrio builds route planning software for city bike couriers.</p>") : null) });
    Object.assign(store.rows.get(ID(1))!, { research_attempts: 1, research_last_attempt_at: new Date(NOW.getTime() - 25 * 3_600_000) });
    const sent: string[] = [];
    await runDailyResearch([], d, async (h) => { sent.push(h); });
    expect(store.rows.get(ID(1))!.research).toMatchObject({ website: null, complete: true });
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("route planning software");
  });
});

describe("the Monday summary", () => {
  const day = (n: number) => new Date(NOW.getTime() - n * 24 * 3_600_000);
  const row = (announced: number, researched: number | null, status: string | null, tapped: number | null) => ({ announced_at: day(announced), research: researched === null ? null : { complete: true }, researched_at: researched === null ? null : day(researched), outreach_status: status, outreach_at: tapped === null ? null : day(tapped) });
  const rows = [row(1, 1, "sent", 1), row(2, 2, "replied", 1), row(3, 3, "skipped", 2), row(3, null, null, null), row(20, 19, "replied", 18)] as unknown as FundedStartupRow[];
  it("counts the last 7 days; a reply counts as sent, so replied never exceeds sent", () => {
    expect(weeklyCounts(rows, NOW)).toEqual({ found: 4, researched: 3, sent: 2, replied: 1, skipped: 1 });
  });
  it("counts this week's reply and research on a round announced earlier", () => {
    expect(weeklyCounts([row(12, 11, "replied", 1), row(9, 2, null, null)] as unknown as FundedStartupRow[], NOW)).toEqual({ found: 0, researched: 1, sent: 1, replied: 1, skipped: 0 });
  });
  it("a tap does not use up a daily attempt, and the daily run may still retry the row", async () => {
    const store = memoryStore(1);
    const d = deps(store, { fetchPage: async () => "refused" as const });
    await researchRow(ID(1), d, "tap");
    expect(store.rows.get(ID(1))).toMatchObject({ research_attempts: 0, research_last_attempt_at: NOW });
    expect(await store.retryCandidates(new Date(NOW.getTime() + 21 * 3_600_000), 5)).toEqual([ID(1)]);
    await researchRow(ID(1), d, "daily");
    expect(store.rows.get(ID(1))!.research_attempts).toBe(1);
  });
  it("says what the numbers come from, and says so when no tap was recorded", () => {
    expect(renderWeekly({ found: 4, researched: 3, sent: 2, replied: 1, skipped: 1 })).toContain("Found 4");
    const none = renderWeekly({ found: 4, researched: 3, sent: 0, replied: 0, skipped: 0 });
    expect(none).toMatch(/no taps recorded/i);
    expect(none).not.toMatch(/Sent 0/);
  });
  it("goes to the founder's own chat only, and a failure is swallowed", async () => {
    const send = vi.fn(async () => undefined);
    await runFundedWeeklySummary({ now: () => NOW, activeSince: async () => rows, send });
    expect(send).toHaveBeenCalledTimes(1);
    await expect(runFundedWeeklySummary({ now: () => NOW, activeSince: async () => { throw new Error("db"); }, send })).resolves.toBeUndefined();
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
  it("the shared file is written again when research made something, because a country or verdict may have changed", async () => {
    const exportFile = vi.fn(async () => undefined);
    await runFundedDigestJob(baseDeps({ exportFile, research: async () => 1 }));
    expect(exportFile).toHaveBeenCalledTimes(2);
    exportFile.mockClear();
    await runFundedDigestJob(baseDeps({ exportFile, research: async () => 0 }));
    expect(exportFile).toHaveBeenCalledTimes(1);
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

  it("works for the founder in the jobs group, and refuses a guest there", async () => {
    vi.stubEnv("JOBHUNT_CHAT_ID", "-200");
    const c = cbDeps();
    const mine = ctx(`fr:k:${ID(1)}`, 42, "group", -200);
    await handleFundedCallback(mine as never, "42", c);
    expect(mine.answerCallbackQuery).not.toHaveBeenCalledWith({ text: "Only the founder can use this." });
    const guest = ctx(`fr:k:${ID(1)}`, 99, "group", -200);
    await handleFundedCallback(guest as never, "42", c);
    expect(guest.answerCallbackQuery).toHaveBeenCalledWith({ text: "Only the founder can use this." });
    vi.unstubAllEnvs();
  });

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
    await vi.waitFor(() => expect(a.reply).toHaveBeenCalledTimes(1));
    expect(String(a.reply.mock.calls[0]![0])).toContain("Zentrio");
    const calls = c.d.modelCalls;
    const again = ctx(`fr:r:${ID(1)}`);
    await handleFundedCallback(again as never, "42", c);
    await vi.waitFor(() => expect(again.reply).toHaveBeenCalledTimes(1));
    expect(c.d.modelCalls).toBe(calls);
  });

  it("refreshes the UI board after a Research tap and after a sent tap (after the toast), not after a refused or missing one (T-143)", async () => {
    const order: string[] = [];
    const d = deps();
    const refreshBoard = vi.fn(async () => { order.push("refresh"); });
    const c = { research: () => d, setOutreach: async (id: string) => id === ID(1), refreshBoard };
    const tap = ctx(`fr:s:${ID(1)}`);
    tap.answerCallbackQuery.mockImplementation(async () => { order.push("toast"); });
    await handleFundedCallback(tap as never, "42", c);
    expect(order).toEqual(["toast", "refresh"]);
    await handleFundedCallback(ctx(`fr:s:${ID(2)}`) as never, "42", c);
    await handleFundedCallback(ctx(`fr:s:${ID(1)}`, 99) as never, "42", c);
    expect(refreshBoard).toHaveBeenCalledTimes(1);
    await handleFundedCallback(ctx(`fr:r:${ID(1)}`) as never, "42", c);
    await vi.waitFor(() => expect(refreshBoard).toHaveBeenCalledTimes(2));
  });

  it("a Research tap does not block the bot: the handler resolves while research is still running, then the brief arrives", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const d = deps(memoryStore(), { fetchPage: async (u) => { await gate; return htmlToPage(u, PAGES[u] ?? "<p></p>"); } });
    const x = ctx(`fr:r:${ID(1)}`);
    expect(await handleFundedCallback(x as never, "42", cbDeps(d))).toBe(true);
    expect(x.answerCallbackQuery).toHaveBeenCalledTimes(1);
    expect(x.reply).not.toHaveBeenCalled();
    release();
    await vi.waitFor(() => expect(x.reply).toHaveBeenCalledTimes(1));
  });
  it("a failure in the detached work is reported to him, not left unhandled", async () => {
    const x = ctx(`fr:r:${ID(1)}`);
    x.reply.mockRejectedValueOnce(new Error("telegram 400")).mockResolvedValue(undefined);
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    await handleFundedCallback(x as never, "42", cbDeps());
    await vi.waitFor(() => expect(x.reply).toHaveBeenCalledTimes(2));
    expect(String(x.reply.mock.calls[1]![0])).toMatch(/failed/i);
    await new Promise((r) => setTimeout(r, 20));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it("two simultaneous taps research once", async () => {
    const c = cbDeps();
    const [a, b] = [ctx(`fr:r:${ID(2)}`), ctx(`fr:r:${ID(2)}`)];
    await Promise.all([handleFundedCallback(a as never, "42", c), handleFundedCallback(b as never, "42", c)]);
    await vi.waitFor(() => expect(a.reply.mock.calls.length + b.reply.mock.calls.length).toBe(2));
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
  const BARE = { kind: "client" as const, website: null, builds: null, roles: [], need: null, contact: null, draft: null, researchedAt: NOW.toISOString() };
  it("names everything missing in one line, prints no empty field, and escapes company names", () => {
    const html = renderBrief({ ...BARE, company: "Bloom & <Wild>" });
    expect(html).toContain("Bloom &amp; &lt;Wild&gt;");
    expect(html).toContain("Not found: website, what it builds, founders, open roles, a likely need, the right person's role, a draft.");
    expect(html.match(/not found/gi)).toHaveLength(1);
    expect(html).not.toMatch(/Website:|Builds:/);
  });
  it("shows people with a search link, facts with their source, and says when a site was found by name", () => {
    const src = "https://zentrio.example/about";
    const html = renderBrief({ ...BARE, company: "Zentrio", country: "NL", website: { text: "https://zentrio.example/", source: src, guessed: true }, facts: [{ kind: "customers", text: "Used by 40 couriers", source: src }], people: [{ name: "Mira Okafor", role: "CEO", source: src, search: "https://www.linkedin.com/search/results/people/?keywords=Mira%20Okafor" }], news: [{ title: "Zentrio raises", url: "https://news.example/z" }] });
    for (const part of ["researched (NL)", "found by name, check it", "Mira Okafor, CEO", "find on LinkedIn", 'Customers: "Used by 40 couriers"', "Zentrio raises"]) expect(html).toContain(part);
    expect(html).not.toContain("founders");
  });
  it("stays under one Telegram message at the maximum size", () => {
    const c = { text: "x".repeat(240), source: "https://a.example/" + "p".repeat(300), quote: "q" };
    const html = renderBrief({ company: "Z", kind: "job", website: c, builds: c, roles: Array(5).fill({ title: "T".repeat(120), url: "https://a.example/" + "j".repeat(300) }), need: c, contact: c, draft: "word ".repeat(80), researchedAt: "",
      facts: Array.from({ length: 16 }, (_, i) => ({ kind: FACT_KINDS[i % 8]!, text: "f".repeat(240), source: c.source })), people: Array(4).fill({ name: "Mira Okafor", role: "CEO", source: c.source, search: c.source }), news: Array(5).fill({ title: "n".repeat(100), url: c.source }) });
    expect(html.length).toBeLessThan(4096);
    expect(html).toContain("Draft (job)"); // facts give way before the draft does
  });
});
