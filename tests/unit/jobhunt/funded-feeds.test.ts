import { describe, it, expect } from "vitest";
import { FUNDED_FEEDS, RECENCY_WINDOW_MS, parseFeed, readAllFeeds, selectCandidates, stripPublisherSuffix, type FeedArticle } from "../../../src/tools/jobhunt/funded-feeds.js";

const wp = (title: string, link: string, date: string, desc = "") =>
  `<item><title><![CDATA[${title}]]></title><link>${link}</link><pubDate>${date}</pubDate><description><![CDATA[<p>${desc}</p>]]></description></item>`;
const rss = (...items: string[]) => `<?xml version="1.0"?><rss><channel><title>x</title>${items.join("")}</channel></rss>`;
const NOW = new Date("2026-12-27T08:00:00Z");

describe("parseFeed", () => {
  it("reads title, link, date and plain-text summary from a CDATA feed", () => {
    const [a] = parseFeed(rss(wp("Monzo announces nearly $500m round", "https://eu.example/monzo", "Sat, 26 Dec 2026 12:00:00 +0000", "The bank &amp; app raised <b>$500m</b>")), { name: "EU", url: "u" });
    expect(a).toMatchObject({ title: "Monzo announces nearly $500m round", url: "https://eu.example/monzo", source: "EU", summary: "The bank & app raised $500m" });
    expect(a!.publishedAt?.toISOString()).toBe("2026-12-26T12:00:00.000Z");
  });

  it("drops an item whose link is not http(s) or has no title", () => {
    const xml = rss(wp("A raises $1m", "javascript:alert(1)", "Sat, 26 Dec 2026 12:00:00 +0000"), `<item><link>https://x.example/a</link></item>`);
    expect(parseFeed(xml, { name: "EU", url: "u" })).toEqual([]);
  });

  it("strips the ' - Publisher' tail only for Google News, and keeps the redirect link", () => {
    const item = `<item><title>Acme raises €5m seed - Tech.eu</title><link>https://news.google.com/rss/articles/abc</link><pubDate>Sat, 26 Dec 2026 12:00:00 GMT</pubDate><source url="https://tech.eu">Tech.eu</source></item>`;
    const [g] = parseFeed(rss(item), { name: "G", url: "u", googleNews: true });
    expect(g!.title).toBe("Acme raises €5m seed");
    expect(g!.url).toBe("https://news.google.com/rss/articles/abc");
    const [plain] = parseFeed(rss(wp("Acme raises €5m seed - and more", "https://x.example/a", "Sat, 26 Dec 2026 12:00:00 GMT")), { name: "EU", url: "u" });
    expect(plain!.title).toBe("Acme raises €5m seed - and more");
  });

  it("gives the same key to one headline from two sites", () => {
    const a = parseFeed(rss(wp("Acme Raises €5M Seed", "https://a.example/1", "Sat, 26 Dec 2026 12:00:00 GMT")), { name: "A", url: "u" })[0]!;
    const b = parseFeed(rss(wp("Acme raises €5m seed!", "https://b.example/2", "Sat, 26 Dec 2026 13:00:00 GMT")), { name: "B", url: "u" })[0]!;
    expect(a.key).toBe(b.key);
  });

  it("stripPublisherSuffix falls back to the last ' - ' when the source tag is missing", () => {
    expect(stripPublisherSuffix("Acme raises $5m - Sifted", null)).toBe("Acme raises $5m");
  });
});

describe("selectCandidates", () => {
  const art = (title: string, hoursAgo: number | null): FeedArticle => ({
    key: title, title, url: "https://x.example/" + title, summary: "", source: "S",
    publishedAt: hoursAgo === null ? null : new Date(NOW.getTime() - hoursAgo * 3_600_000),
  });

  it("keeps recent funding-like articles once, and drops old, undated and unrelated ones", () => {
    const out = selectCandidates([art("A raises $5m", 5), art("A raises $5m", 6), art("B raises $5m", RECENCY_WINDOW_MS / 3_600_000 + 1), art("C raises $5m", null), art("Weather today", 2)], NOW);
    expect(out.map((a) => a.title)).toEqual(["A raises $5m"]);
  });

  it("drops an article dated in the future", () => {
    expect(selectCandidates([art("A raises $5m", -48)], NOW)).toEqual([]);
  });
});

describe("readAllFeeds", () => {
  it("one dead feed never stops the others", async () => {
    const feeds = [{ name: "dead", url: "https://dead.example" }, { name: "down", url: "https://down.example" }, { name: "ok", url: "https://ok.example" }];
    const fetchImpl = async (url: string) => {
      if (url.includes("dead")) throw new Error("ECONNRESET");
      if (url.includes("down")) return { ok: false, status: 403, text: async () => "" };
      return { ok: true, status: 200, text: async () => rss(wp("A raises $5m", "https://ok.example/a", "Sat, 26 Dec 2026 12:00:00 GMT")) };
    };
    const { articles, failures } = await readAllFeeds(feeds, fetchImpl);
    expect(articles).toHaveLength(1);
    expect(failures).toEqual([{ feed: "dead", cause: "ECONNRESET" }, { feed: "down", cause: "HTTP 403" }]);
  });

  it("lists the verified feeds and none of the 403 ones", () => {
    const names = FUNDED_FEEDS.map((f) => f.url).join(" ");
    expect(names).toContain("eu-startups.com/feed");
    expect(FUNDED_FEEDS.length).toBeGreaterThanOrEqual(30);
    expect(new Set(FUNDED_FEEDS.map((f) => f.name)).size).toBe(FUNDED_FEEDS.length);
    expect(names).toContain("inc42.com");
    expect(names).not.toMatch(/entrackr|krasia|vestbee|techinasia|venturebeat/);
    expect(names).not.toMatch(/finsmes|techfundingnews|mtsprout|tag\/funding/);
  });
});

describe("parseFeed summaries", () => {
  it("decodes double-escaped entities and drops a Google News description that only repeats the title", () => {
    const g = `<item><title>Acme raises €5m seed - Digg</title><link>https://news.google.com/rss/articles/a</link><pubDate>Sat, 26 Dec 2026 12:00:00 GMT</pubDate><description>&lt;a href="x"&gt;Acme raises €5m seed&lt;/a&gt;&amp;nbsp;&amp;nbsp;&lt;font&gt;Digg&lt;/font&gt;</description><source url="https://d">Digg</source></item>`;
    expect(parseFeed(rss(g), { name: "G", url: "u", googleNews: true })[0]!.summary).toBe("");
    const wpItem = wp("Acme raises €5m seed", "https://x.example/a", "Sat, 26 Dec 2026 12:00:00 GMT", "Tom &amp;amp; Jerry &amp;nbsp;Labs");
    expect(parseFeed(rss(wpItem), { name: "EU", url: "u" })[0]!.summary).toBe("Tom & Jerry Labs");
  });
});
