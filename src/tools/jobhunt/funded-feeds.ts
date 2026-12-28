/**
 * FounderOS - funded-startups feed reader (T-132)
 * ===============================================
 * Reads public funding-news RSS feeds and turns each item into a plain article. No keys, no browser, no model.
 * The text is UNTRUSTED: it goes on to the model as data and is checked in code afterwards (funded-extract.ts).
 *
 * One dead feed never stops the others: `readAllFeeds` collects a failure per feed and carries on. Feeds
 * verified 2026-12-27 from the VPS (HTTP 200, fresh funding items): EU-Startups, Silicon Canals, Tech.eu,
 * TechCrunch startups and venture, Arctic Startup, UKTN, AlleyWatch and a Google News search. FinSMEs,
 * Tech Funding News and MTSprout answered 403, so they are not listed; the old Silicon Canals funding tag feed
 * is stale (newest item 2026-07-21).
 */

import { createHash } from "node:crypto";
import { FUNDING_SOURCES, RSS_TITLE_PATTERN } from "./funding-scraper.js";

export interface FundedFeed {
  readonly name: string;
  readonly url: string;
  /** Google News titles end with " - Publisher", and its links are redirects. */
  readonly googleNews?: true;
}

export interface FeedArticle {
  /** Hash of the normalised headline: one story on three sites is one key. */
  readonly key: string;
  readonly title: string;
  readonly url: string;
  readonly summary: string;
  readonly publishedAt: Date | null;
  readonly source: string;
}

export interface FeedFailure {
  readonly feed: string;
  readonly cause: string;
}

/** Longest summary kept per article: enough for amount and round, small enough to batch. */
export const SUMMARY_MAX_CHARS = 500;
/** Per-feed HTTP deadline. */
export const FEED_TIMEOUT_MS = 15_000;
/** Only articles published this recently are read, so the first run cannot dump weeks of old news. */
export const RECENCY_WINDOW_MS = 3 * 24 * 3_600_000;

const USER_AGENT = "founderos-funded-digest/1.0 (+funding news reader)";

const euStartupsUrl = FUNDING_SOURCES.find((s) => s.name === "EU-Startups")?.url ?? "https://www.eu-startups.com/feed/";
const googleSearch = (q: string, gl = "NL"): string =>
  `https://news.google.com/rss/search?q=${encodeURIComponent(q)}&hl=en&gl=${gl}&ceid=${gl}:en`;
const regionalNews = (name: string, query: string, gl: string): FundedFeed => ({ name, url: googleSearch(`${query} startup raises funding when:3d`, gl), googleNews: true });

export const FUNDED_FEEDS: readonly FundedFeed[] = [
  { name: "EU-Startups", url: euStartupsUrl },
  { name: "Silicon Canals", url: "https://siliconcanals.com/feed/" },
  { name: "Tech.eu", url: "https://tech.eu/feed/" },
  { name: "TechCrunch Startups", url: "https://techcrunch.com/category/startups/feed/" },
  { name: "TechCrunch Venture", url: "https://techcrunch.com/category/venture/feed/" },
  { name: "Arctic Startup", url: "https://arcticstartup.com/feed/" },
  { name: "UKTN", url: "https://uktech.news/feed" },
  { name: "AlleyWatch", url: "https://alleywatch.com/feed/" },
  { name: "Google News NL", url: googleSearch("startup raises funding Netherlands when:3d"), googleNews: true },
  // Regional feeds probed from the VPS on 2026-12-28 (HTTP 200, recent items): worldwide cover, T-141.
  { name: "Inc42", url: "https://inc42.com/feed/" },
  { name: "YourStory", url: "https://yourstory.com/feed" },
  { name: "e27", url: "https://e27.co/feed/" },
  { name: "TechNode", url: "https://technode.com/feed/" },
  { name: "BetaKit", url: "https://betakit.com/feed/" },
  { name: "Startup Daily", url: "https://www.startupdaily.net/feed/" },
  { name: "SmartCompany", url: "https://www.smartcompany.com.au/feed/" },
  { name: "Disrupt Africa", url: "https://disrupt-africa.com/feed/" },
  { name: "TechCabal", url: "https://techcabal.com/feed/" },
  { name: "LatamList", url: "https://latamlist.com/feed/" },
  { name: "Contxto", url: "https://contxto.com/en/feed/" },
  { name: "Startupi", url: "https://startupi.com.br/feed/" },
  { name: "Maddyness", url: "https://www.maddyness.com/feed/" },
  { name: "Sifted", url: "https://sifted.eu/feed" },
  { name: "Deutsche Startups", url: "https://www.deutsche-startups.de/feed/" },
  { name: "Crunchbase News", url: "https://news.crunchbase.com/feed/" },
  { name: "GeekWire", url: "https://www.geekwire.com/feed/" },
  { name: "PR Newswire VC", url: "https://www.prnewswire.com/rss/financial-services-latest-news/venture-capital-list.rss" },
  { name: "The Recursive", url: "https://therecursive.com/feed/" },
  { name: "The SaaS News", url: "https://www.thesaasnews.com/feed" },
  regionalNews("Google News India", "India", "IN"),
  regionalNews("Google News Southeast Asia", "Singapore OR Indonesia OR Vietnam", "SG"),
  regionalNews("Google News Middle East", "UAE OR Saudi OR Egypt OR Israel", "AE"),
  regionalNews("Google News Africa", "Nigeria OR Kenya OR \"South Africa\"", "NG"),
  regionalNews("Google News Latin America", "Brazil OR Mexico OR Colombia", "BR"),
  regionalNews("Google News Australia", "Australia OR \"New Zealand\"", "AU"),
  { name: "Google News AI", url: googleSearch("AI startup raises seed OR \"Series A\" when:3d"), googleNews: true },
];

/** Words that make a headline worth a model call. Cheap and lenient: the model and the code checks decide. */
const FUNDING_WORDS: readonly string[] = [
  "raise", "funding", "seed", "series", "round", "secure", "investment", "invest", "financing", "million", "backed", "€", "$", "£",
  "₹", "crore", "lakh", "naira", "₦", "rand", "levée", "lève", "finanzierung", "millionen", "rodada", "aporte", "inversión", "ronda",
];

const ITEM_PATTERN = /<item[\s>][\s\S]*?<\/item>/gi;
const LINK_PATTERN = /<link>\s*(?:<!\[CDATA\[)?\s*([^<\s]+?)\s*(?:\]\]>)?\s*<\/link>/i;
const DESCRIPTION_PATTERN = /<description>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/description>/i;
const PUBDATE_PATTERN = /<pubDate>\s*([^<]+?)\s*<\/pubDate>/i;
const SOURCE_PATTERN = /<source[^>]*>(?:<!\[CDATA\[)?([\s\S]*?)(?:\]\]>)?<\/source>/i;

const NAMED_ENTITIES: Readonly<Record<string, string>> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };

/** Decode the entities feeds carry. Run once, after tags are removed, so a decoded "<" cannot become markup. */
export function decodeEntities(text: string): string {
  return text.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (whole, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) return safeCodePoint(parseInt(body.slice(2), 16), whole);
    if (body.startsWith("#")) return safeCodePoint(parseInt(body.slice(1), 10), whole);
    return NAMED_ENTITIES[body.toLowerCase()] ?? whole;
  });
}

function safeCodePoint(code: number, fallback: string): string {
  return Number.isInteger(code) && code > 0 && code <= 0x10ffff ? String.fromCodePoint(code) : fallback;
}

/** Feed markup to plain text: tags dropped (twice, for double-escaped HTML), entities decoded, spaces collapsed. */
export function plainText(raw: string): string {
  // Entities decode twice because some feeds double-escape ("&amp;nbsp;"); tags go after each pass so a decoded "<" is never markup.
  const once = decodeEntities(raw.replace(/<[^>]*>/g, " ")).replace(/<[^>]*>/g, " ");
  return decodeEntities(once).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

/** Drop Google News's " - Publisher" tail. Only called for Google News items. */
export function stripPublisherSuffix(title: string, publisher: string | null): string {
  const suffix = publisher ? ` - ${publisher}` : null;
  if (suffix && title.endsWith(suffix)) return title.slice(0, -suffix.length).trim();
  const cut = title.lastIndexOf(" - ");
  return cut > 0 ? title.slice(0, cut).trim() : title;
}

/** Hash of the headline with case, punctuation and spacing removed. */
export function articleKey(title: string): string {
  const normalised = title.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
  return createHash("sha1").update(normalised).digest("hex").slice(0, 20);
}

/** Parse one RSS document into articles. Items with no title or no http(s) link are dropped. */
export function parseFeed(xml: string, feed: FundedFeed): FeedArticle[] {
  const out: FeedArticle[] = [];
  for (const block of xml.match(ITEM_PATTERN) ?? []) {
    const rawTitle = [...block.matchAll(RSS_TITLE_PATTERN)][0]?.[1];
    const url = LINK_PATTERN.exec(block)?.[1] ?? "";
    if (!rawTitle || !/^https?:\/\//i.test(url)) continue;
    const publisher = feed.googleNews ? plainText(SOURCE_PATTERN.exec(block)?.[1] ?? "") || null : null;
    const plain = plainText(rawTitle);
    const title = feed.googleNews ? stripPublisherSuffix(plain, publisher) : plain;
    if (!title) continue;
    const published = new Date(PUBDATE_PATTERN.exec(block)?.[1] ?? "");
    const summary = plainText(DESCRIPTION_PATTERN.exec(block)?.[1] ?? "");
    out.push({
      key: articleKey(title),
      title,
      url,
      // Google News descriptions only repeat the headline and the publisher: no new facts for the model.
      summary: feed.googleNews && summary.startsWith(title) ? "" : summary.slice(0, SUMMARY_MAX_CHARS),
      publishedAt: Number.isNaN(published.getTime()) ? null : published,
      source: feed.name,
    });
  }
  return out;
}

/** Does the headline or summary look like a funding story at all? */
export function isFundingLike(article: Pick<FeedArticle, "title" | "summary">): boolean {
  const text = `${article.title} ${article.summary}`.toLowerCase();
  return FUNDING_WORDS.some((word) => text.includes(word));
}

/**
 * Keep articles published inside the window, drop repeats of one headline, and keep only funding-like ones.
 * An article with no usable date is dropped: it cannot be placed in the window, and guessing would let old news in.
 */
export function selectCandidates(articles: readonly FeedArticle[], now: Date, windowMs: number = RECENCY_WINDOW_MS): FeedArticle[] {
  const seen = new Set<string>();
  const out: FeedArticle[] = [];
  for (const a of articles) {
    if (!a.publishedAt || now.getTime() - a.publishedAt.getTime() > windowMs || a.publishedAt.getTime() > now.getTime() + 3_600_000) continue;
    if (seen.has(a.key) || !isFundingLike(a)) continue;
    seen.add(a.key);
    out.push(a);
  }
  return out;
}

type FetchLike = (url: string, init: { headers: Record<string, string>; signal: AbortSignal; redirect: "follow" }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** Read every feed. A feed that fails is reported in `failures` and never stops the rest. */
export async function readAllFeeds(
  feeds: readonly FundedFeed[] = FUNDED_FEEDS,
  fetchImpl: FetchLike = fetch as unknown as FetchLike,
): Promise<{ articles: FeedArticle[]; failures: FeedFailure[] }> {
  const results = await Promise.all(
    feeds.map(async (feed): Promise<{ articles: FeedArticle[] } | { failure: FeedFailure }> => {
      try {
        const res = await fetchImpl(feed.url, {
          headers: { "User-Agent": USER_AGENT, Accept: "application/rss+xml, application/xml, text/xml" },
          signal: AbortSignal.timeout(FEED_TIMEOUT_MS),
          redirect: "follow",
        });
        if (!res.ok) return { failure: { feed: feed.name, cause: `HTTP ${res.status}` } };
        const articles = parseFeed(await res.text(), feed);
        if (articles.length === 0) return { failure: { feed: feed.name, cause: "no items in the feed" } };
        return { articles };
      } catch (err) {
        return { failure: { feed: feed.name, cause: err instanceof Error ? err.message.slice(0, 120) : "request failed" } };
      }
    }),
  );
  return {
    articles: results.flatMap((r) => ("articles" in r ? r.articles : [])),
    failures: results.flatMap((r) => ("failure" in r ? [r.failure] : [])),
  };
}
