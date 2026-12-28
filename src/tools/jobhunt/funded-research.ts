/**
 * FounderOS - build the dossier of one funded startup (T-135, T-140)
 * =====================================================================
 * Reads every free public source we have: the funding article, other news stories, the Y Combinator and GitHub
 * records, the company's own site (about, team, customers, pricing, product, contact, careers) and its job board. Every
 * fact is text found on a page we fetched, shown with that page's link (funded-facts.ts); roles come from links and
 * boards, never from the model (funded-roles.ts); the site is found by link, record or a checked guess (funded-site.ts).
 * A record or a story counts only when it is about the same company, not another one with its name. The country, when
 * the news did not give it, comes from a location fact, and the row is scored again with it. LinkedIn is never opened.
 */

import { classifyTrack } from "./tracks.js";
import type { ExtractModel } from "./funded-extract.js";
import { isFundingLike } from "./funded-feeds.js";
import { parseJson, writeDraft } from "./funded-draft.js";
import { claimsMessages, countryOf, verifiedFacts, type Claim, type Fact, type Person } from "./funded-facts.js";
import { boardOn, engineeringRoles, roleLinks, type BoardReader, type Role } from "./funded-roles.js";
import type { Page, PageResult } from "./funded-research-fetch.js";
import { findSite, guessSites, isCareersLink, ownPages, tiedSite } from "./funded-site.js";
import type { CompanyRecord, CompanySources, NewsLink } from "./funded-sources.js";
import { hostOf, isOrdinaryWord, isSameCompany, namesCompany, norm, sameSite, topicOf } from "./funded-text.js";

export type { Claim, Fact, Person } from "./funded-facts.js";
export type { Role } from "./funded-roles.js";

/** The shape of a stored brief. A row with an older one is researched again. */
export const BRIEF_VERSION = 2;
export type Verdict = "job_target" | "client_lead" | "skip";
export interface Brief {
  readonly v?: number;
  readonly company: string;
  readonly kind: "job" | "client";
  readonly website: Claim | null;
  readonly builds: Claim | null;
  /** Open roles that belong to one of his tracks (`classifyTrack`). */
  readonly roles: readonly Role[];
  /** Other engineering roles found: counted, never listed as a fit. */
  readonly otherRoles?: number;
  readonly need: Claim | null;
  readonly contact: Claim | null;
  readonly facts?: readonly Fact[];
  readonly people?: readonly Person[];
  /** Other stories about the company that were read. */
  readonly news?: readonly NewsLink[];
  /** Found while researching a row that had no country. */
  readonly country?: string | null;
  readonly draft: string | null;
  readonly researchedAt: string;
  /** The article or the linked site refused or timed out: an empty field means "could not be read", not "not found". */
  readonly unreadable?: boolean;
  /** The article loaded but never names the company, and no other source did: nothing was used. */
  readonly unnamed?: boolean;
  /** The model answered and the site or a story was read. Only a complete brief is stored as final; the rest is retried. */
  readonly complete?: boolean;
}
export interface ResearchInput { readonly company: string; readonly whatItDoes: string | null; readonly verdict: Verdict; readonly articleUrl: string; readonly country?: string | null }
export interface ResearchDeps {
  readonly fetchPage: (url: string) => Promise<PageResult>;
  readonly model: ExtractModel;
  readonly sources?: CompanySources;
  readonly readBoard?: BoardReader;
  /** The verdict once the country is known, for a row that had none. */
  readonly rescore?: (country: string) => Verdict;
}

const pageOrNull = (r: PageResult): Page | null => (r === "refused" ? null : r);
const kindOf = (v: Verdict): Brief["kind"] => (v === "client_lead" ? "client" : "job");

const HEADLINE_DAYS = 45;
/** The headline itself names the company and its funding, within weeks of the round. Names under 4 letters are too common for this. */
const raisedLately = (n: NewsLink, company: string, now: Date): boolean =>
  norm(company).length >= 4 && namesCompany(n.title, company) && isFundingLike({ title: n.title, summary: "" }) && n.at !== undefined && now.getTime() - Date.parse(n.at) <= HEADLINE_DAYS * 24 * 3_600_000;

/** The roles on the company's own pages and on the job board they point to. */
async function openRoles(home: Page | null, careers: readonly Page[], company: string, readBoard: BoardReader | undefined): Promise<Role[]> {
  if (!home) return [];
  const board = careers.map((p) => boardOn(p, company, true)).find((b) => b !== null) ?? boardOn(home, company, false);
  const listed = board && readBoard ? await readBoard(board).catch(() => []) : []; // allow-failopen: the links on the pages still count
  const all = [...engineeringRoles(listed), ...roleLinks(home, false), ...careers.flatMap((p) => roleLinks(p, true))];
  const key = (r: Role): string => r.url.replace(/[?#].*$/, "").replace(/\/$/, "");
  return [...new Map(all.reverse().map((r) => [key(r), r])).values()].reverse();
}

export async function researchCompany(input: ResearchInput, deps: ResearchDeps, now: Date): Promise<Brief> {
  const { company } = input;
  const empty: Brief = { v: BRIEF_VERSION, company, kind: kindOf(input.verdict), website: null, builds: null, roles: [], need: null, contact: null, draft: null, researchedAt: now.toISOString() };
  const none = async (): Promise<readonly never[]> => [];
  const [first, newsLinks, ...recordLists] = await Promise.all([
    deps.fetchPage(input.articleUrl), (deps.sources?.news ?? none)(company), (deps.sources?.yc ?? none)(company), (deps.sources?.github ?? none)(company),
  ]);
  const articleRefused = first === "refused";
  const article = pageOrNull(first);
  const named = article && namesCompany(article.text, company) ? article : null;

  // Another story counts when it is about the same company, or when a recent headline says this name raised money.
  const topic = topicOf(company, input.whatItDoes, named ? [named.text] : []);
  const aboutIt = (link: NewsLink, page: Page): boolean => namesCompany(page.text, company) && !isOrdinaryWord(page.text, company) && (isSameCompany(page.text, topic) || raisedLately(link, company, now));
  const stories = (await Promise.all(newsLinks.filter((n) => n.url !== article?.url).map(async (n) => ({ link: n, page: pageOrNull(await deps.fetchPage(n.url)) }))))
    .filter((s): s is { link: NewsLink; page: Page } => s.page !== null && aboutIt(s.link, s.page))
    .filter((s, i, all) => s.page.text !== article?.text && all.findIndex((o) => o.page.text === s.page.text) === i);
  const articles = [...(named ? [named] : []), ...stories.map((s) => s.page)];
  const full = topicOf(company, input.whatItDoes, articles.map((a) => a.text));
  const records = (recordLists.flat() as CompanyRecord[]).filter((r) => isSameCompany(`${company} ${r.page.text}`, full));
  // An article that never names the company is a shell, a consent page or the wrong page: nothing on it is used.
  if (articles.length === 0 && records.length === 0) return { ...empty, unreadable: articleRefused, unnamed: article !== null, complete: false };

  const linked = [
    ...articles.flatMap((a) => { const s = tiedSite(a, company); return s ? [{ site: s, via: a.url }] : []; }),
    ...records.flatMap((r) => (r.site ? [{ site: r.site, via: r.page.url }] : [])),
  ];
  const found = await findSite(linked, guessSites(company, input.country ?? null), full, deps.fetchPage);
  const { home } = found;
  const own = home ? ownPages(home) : { careers: [], others: [] };
  const readAll = async (urls: readonly string[]): Promise<Page[]> => (await Promise.all(urls.map((u) => deps.fetchPage(u)))).map(pageOrNull).filter((p): p is Page => p !== null);
  const [careers, others] = await Promise.all([readAll(own.careers), readAll(own.others)]);
  const deeper = await readAll(home && careers.length === 0 ? [...new Set(others.flatMap((p) => p.links).filter((l) => isCareersLink(l) && sameSite(hostOf(l.href), hostOf(home.url))).map((l) => l.href))].slice(0, 1) : []);
  const engineering = await openRoles(home, [...careers, ...deeper], company, deps.readBoard);
  const roles = engineering.filter((r) => classifyTrack(r.title) !== null);

  const unreadable = home === null && (articleRefused || found.linkedRefused);
  const settled = home !== null || (articles.length > 0 && !articleRefused && !found.linkedFailed);
  const brief: Brief = {
    ...empty, unreadable, complete: false, roles: roles.slice(0, 10), otherRoles: engineering.length - roles.length,
    website: home ? { text: `${new URL(home.url).origin}/`, source: found.via ?? home.url, ...(found.via ? {} : { guessed: true }) } : null,
    news: stories.map((s) => ({ title: s.link.title, url: s.page.url })),
  };
  const ownSet = new Set<Page>([...(home ? [home] : []), ...others, ...careers, ...deeper, ...records.map((r) => r.page)]);
  const pages = [...ownSet, ...articles];
  let withFacts: Brief;
  let verdict = input.verdict;
  try {
    const picked = verifiedFacts(parseJson((await deps.model(claimsMessages(company, [...(home ? [home] : []), ...articles, ...pages.filter((p) => p !== home && !articles.includes(p))]))).content), pages, company, (p) => ownSet.has(p));
    const country = input.country ? null : countryOf(picked.facts.filter((f) => f.kind === "location").map((f) => f.text)) ?? countryOf(records.flatMap((r) => / is located in: ([^.]{2,200})/.exec(r.page.text)?.[1] ?? []));
    if (country && deps.rescore) verdict = deps.rescore(country);
    withFacts = { ...brief, ...picked, kind: kindOf(verdict === "skip" ? input.verdict : verdict), country, complete: settled };
  } catch {
    return brief; // allow-failopen: a model failure leaves the page facts, and the brief is not final, so it is tried again
  }
  const quotes = [withFacts.builds?.quote, withFacts.need?.quote, withFacts.contact?.quote, ...(withFacts.facts ?? []).filter((f) => f.kind !== "investors").slice(0, 4).map((f) => f.text)].filter((q): q is string => Boolean(q));
  try {
    return { ...withFacts, draft: await writeDraft(company, withFacts.kind, quotes, deps.model) };
  } catch {
    return { ...withFacts, complete: false }; // allow-failopen: no draft is "not found"; the verified facts are still worth sending
  }
}
