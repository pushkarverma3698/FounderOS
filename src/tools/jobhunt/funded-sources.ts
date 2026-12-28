/**
 * FounderOS - other public sources about a funded startup (T-140)
 * =================================================================
 * The funding article is one source. This adds the free ones that answered from the server on 2026-12-28: other news
 * stories (Bing News RSS), Y Combinator's public company list (the yc-oss mirror) and the company's public GitHub
 * organisation. Each record becomes a `Page`, so every fact taken from it is checked word for word like any other
 * page. All reads go through `fetchBody` (public hosts, size and time limits). Nothing here throws: a source that does
 * not answer adds nothing. No contact detail is kept. Checked and left out: DuckDuckGo, Brave and GDELT refuse the
 * server, Hacker News had 3 hits for 7 companies.
 */

import { childLogger } from "../../infra/logger.js";
import { decodeEntities } from "./funded-feeds.js";
import { fetchBody, redactContacts, type Page } from "./funded-research-fetch.js";
import { namesCompany, norm } from "./funded-text.js";

const log = childLogger({ module: "funded-sources" });

/** A public record of the company: its text as a page, and the website the record gives. */
export interface CompanyRecord { readonly page: Page; readonly site: string | null }
export interface NewsLink { readonly title: string; readonly url: string; /** ISO date the feed gave. */ readonly at?: string }
export interface CompanySources {
  /** Other stories whose headline or summary names the company, newest first. */
  readonly news: (company: string) => Promise<readonly NewsLink[]>;
  readonly yc: (company: string) => Promise<readonly CompanyRecord[]>;
  readonly github: (company: string) => Promise<readonly CompanyRecord[]>;
}

export const NEWS_MAX = 6;
const YC_CACHE_MS = 24 * 3_600_000;
const YC_YEARS = 4;
type Read = (url: string, kind: "feed" | "json") => ReturnType<typeof fetchBody>;

const text = (v: unknown, max: number): string => (typeof v === "string" ? redactContacts(v).replace(/\s+/g, " ").trim().slice(0, max) : "");
const site = (v: unknown): string | null => {
  if (typeof v !== "string" || !v.trim()) return null;
  try { return `${new URL(/^https?:\/\//i.test(v) ? v : `https://${v}`).origin}/`; } catch { return null; } // allow-failopen: a malformed address is no address
};
/** "Label: value." sentences for the values that are there. */
const sentences = (parts: ReadonlyArray<readonly [string, string]>): string => parts.filter(([, v]) => v).map(([k, v]) => (k ? `${k}: ${v}.` : `${v.replace(/[.\s]+$/, "")}.`)).join(" ");

/** Pure: the stories in a Bing News RSS reply that name the company. The publisher's address is the `url` parameter of Bing's own link. */
export function parseBingNews(xml: string, company: string): NewsLink[] {
  const out: NewsLink[] = [];
  for (const item of xml.match(/<item>[\s\S]{0,8000}?<\/item>/gi) ?? []) {
    const field = (tag: string): string => decodeEntities(new RegExp(`<${tag}>([\\s\\S]{0,4000}?)</${tag}>`, "i").exec(item)?.[1] ?? "").trim();
    let url: string | null = null;
    try { url = new URL(field("link")).searchParams.get("url"); } catch { /* allow-failopen: a broken item is skipped below */ }
    const title = field("title");
    const at = Date.parse(field("pubDate"));
    if (url && /^https?:\/\//i.test(url) && namesCompany(`${title}. ${field("description")}`, company)) out.push({ title: text(title, 200), url, ...(Number.isNaN(at) ? {} : { at: new Date(at).toISOString() }) });
  }
  return [...new Map(out.map((n) => [n.url, n])).values()].slice(0, NEWS_MAX);
}

/** Pure: one Y Combinator entry as a record. */
export function ycRecord(raw: Record<string, unknown>): CompanyRecord | null {
  const name = text(raw["name"], 120);
  const url = typeof raw["url"] === "string" && raw["url"].startsWith("https://www.ycombinator.com/") ? raw["url"] : null;
  if (!name || !url) return null;
  const size = typeof raw["team_size"] === "number" && raw["team_size"] > 0 ? `${raw["team_size"]} people` : "";
  return {
    site: site(raw["website"]),
    page: { url, links: [], text: sentences([["", text(raw["one_liner"], 300) && `${name}: ${text(raw["one_liner"], 300)}`], ["", text(raw["long_description"], 3_000)], [`${name} is located in`, text(raw["all_locations"], 200)], [`${name} team size`, size], ["Y Combinator batch", text(raw["batch"], 40)]]) },
  };
}

/** Pure: one GitHub organisation and its latest repositories as a record. Its email and social names are never read. */
export function githubRecord(org: Record<string, unknown>, repos: readonly Record<string, unknown>[]): CompanyRecord | null {
  const url = typeof org["html_url"] === "string" && org["html_url"].startsWith("https://github.com/") ? org["html_url"] : null;
  if (!url) return null;
  const name = text(org["name"], 120) || text(org["login"], 120);
  const own = repos.filter((r) => r["fork"] !== true);
  const languages = [...new Set(own.map((r) => text(r["language"], 40)).filter(Boolean))].join(", ");
  const about = own.filter((r) => text(r["description"], 10)).slice(0, 6).map((r) => ["", `${text(r["name"], 60)}: ${text(r["description"], 240)}`] as const);
  return { site: site(org["blog"]), page: { url, links: [], text: sentences([["", text(org["description"], 400) && `${name}: ${text(org["description"], 400)}`], [`${name} is located in`, text(org["location"], 100)], [`${name} writes its public code in`, languages], ...about]) } };
}

const json = async <T>(read: Read, url: string): Promise<T | null> => {
  const got = await read(url, "json");
  if (got === null || got === "refused") return null;
  try { return JSON.parse(got.body) as T; } catch { return null; } // allow-failopen: a cut or broken reply is no record
};
const objects = (v: unknown): Record<string, unknown>[] => (Array.isArray(v) ? v.filter((x): x is Record<string, unknown> => typeof x === "object" && x !== null) : []);

/** The live sources. The YC list (about 4 MB) is read once a day and kept in memory. */
export function realSources(read: Read = fetchBody, now: () => number = Date.now): CompanySources {
  let yc: { at: number; list: Promise<Record<string, unknown>[]> } | null = null;
  const loadYc = async (): Promise<Record<string, unknown>[]> => {
    const year = new Date(now()).getUTCFullYear() + 1;
    const names = Array.from({ length: YC_YEARS }, (_, i) => ["winter", "spring", "summer", "fall"].map((s) => `${s}-${year - i}`)).flat();
    const files = await Promise.all(names.map((n) => json<unknown>(read, `https://yc-oss.github.io/api/batches/${n}.json`)));
    const list = files.flatMap(objects);
    if (list.length === 0) { yc = null; log.warn("The Y Combinator list did not answer"); }
    return list;
  };
  const quiet = <A, T>(source: string, run: (a: A) => Promise<readonly T[]>) => (a: A): Promise<readonly T[]> =>
    run(a).catch((err: unknown) => { log.warn({ source, err: String(err).slice(0, 200) }, "Company source failed"); return []; }); // allow-failopen: one source less, the others still answer
  return {
    news: quiet("news", async (company: string) => {
      // Funding stories first: a plain search for a name like "Amorphous" is full of other things.
      const found = await Promise.all([`"${company}" (startup OR raises OR funding)`, `"${company}"`].map((q) => read(`https://www.bing.com/news/search?q=${encodeURIComponent(q)}&format=rss&mkt=en-US`, "feed")));
      const links = found.flatMap((got) => (got === null || got === "refused" ? [] : parseBingNews(got.body, company)));
      return [...new Map(links.map((n) => [n.url, n])).values()].slice(0, NEWS_MAX);
    }),
    yc: quiet("yc", async (company: string) => {
      if (!yc || now() - yc.at > YC_CACHE_MS) yc = { at: now(), list: loadYc() };
      return (await yc.list).filter((c) => norm(String(c["name"] ?? "")) === norm(company)).slice(0, 3).flatMap((c) => ycRecord(c) ?? []);
    }),
    github: quiet("github", async (company: string) => {
      const key = norm(company).replace(/ /g, "");
      const found = objects((await json<{ items?: unknown }>(read, `https://api.github.com/search/users?q=${encodeURIComponent(`${company} type:org`)}&per_page=5`))?.items);
      const login = found.map((o) => String(o["login"] ?? "")).find((l) => /^[A-Za-z0-9-]{1,39}$/.test(l) && [key, `${key}ai`, `${key}hq`, `${key}labs`, `${key}inc`].includes(norm(l).replace(/ /g, "")));
      if (!login) return [];
      const [org, repos] = await Promise.all([json<Record<string, unknown>>(read, `https://api.github.com/orgs/${login}`), json<unknown>(read, `https://api.github.com/orgs/${login}/repos?sort=pushed&per_page=15`)]);
      const record = org ? githubRecord(org, objects(repos)) : null;
      return record ? [record] : [];
    }),
  };
}
