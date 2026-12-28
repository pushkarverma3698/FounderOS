/**
 * FounderOS - find a funded startup's own website (T-140)
 * ========================================================
 * In order of trust: a link in a news story under the company's own name or domain, the address in its Y Combinator or
 * GitHub record, then a guess from its name. A guess counts only when the page names the company AND talks about the
 * same thing (`overlap`), because many startups share a name; it is marked as a guess in the brief.
 */

import { checkUrl, type Page, type PageResult } from "./funded-research-fetch.js";
import { hostOf, namesCompany, norm, overlap, sameSite, type Topic } from "./funded-text.js";

const NOT_A_SITE = /(^|\.)(twitter|x|facebook|instagram|youtube|linkedin|github|crunchbase|medium|reddit|t|wikipedia|google|apple)\.(com|co|me)$/;

/** The link on a news page that belongs to the company: its anchor is the company name, or its domain is the company name. */
export function tiedSite(page: Page, company: string): string | null {
  const key = norm(company).replace(/ /g, "");
  const articleHost = hostOf(page.url);
  for (const l of page.links) {
    const host = hostOf(l.href);
    if (!host || host === articleHost || NOT_A_SITE.test(host) || !checkUrl(l.href)) continue;
    const label = host.split(".").slice(-2, -1)[0] ?? "";
    if (norm(l.text) === norm(company) || label.replace(/-/g, "") === key) return `${new URL(l.href).origin}/`;
  }
  return null;
}

const SUFFIX = /\s+(ai|labs?|technolog(?:y|ies)|tech|software|systems|health|inc|io|app|hq|group|studios?)$/;
const COUNTRY_TLD: Readonly<Record<string, string>> = { NL: "nl", GB: "co.uk", DE: "de", FR: "fr", IN: "in", JP: "co.jp", ES: "es", SE: "se", EE: "ee", CH: "ch", BR: "com.br", AU: "com.au", CA: "ca", IL: "co.il", BE: "be", DK: "dk", FI: "fi", NO: "no" };
/** Most guesses tried for one company. */
export const GUESS_MAX = 14;

/** Likely addresses from the name alone, best first. Empty for a name with letters a domain cannot hold. */
export function guessSites(company: string, country: string | null): string[] {
  const full = norm(company);
  if (!/^[a-z0-9 ]{2,60}$/.test(full)) return [];
  const short = full.replace(SUFFIX, "");
  const suffix = full.slice(short.length).trim();
  const hosts = new Set<string>();
  const labels = [...new Set([full.replace(/ /g, ""), short.replace(/ /g, "")])].filter((l) => l.length >= 2);
  if (suffix === "ai" || suffix === "io" || suffix === "app") hosts.add(`${short.replace(/ /g, "")}.${suffix}`);
  for (const tld of ["com", "ai", ...(country && COUNTRY_TLD[country] ? [COUNTRY_TLD[country]!] : []), "io", "co", "dev", "app"]) for (const l of labels) hosts.add(`${l}.${tld}`);
  if (full.includes(" ")) hosts.add(`${full.replace(/ /g, "-")}.com`);
  return [...hosts].slice(0, GUESS_MAX).map((h) => `https://${h}/`);
}

export interface FoundSite {
  readonly home: Page | null;
  /** Where the address came from: the story or the record, or null for a guess. */
  readonly via: string | null;
  /** A linked address did not answer: it may tomorrow. */
  readonly linkedFailed: boolean;
  readonly linkedRefused: boolean;
}

/** Reads the candidate addresses. `linked` are tied to the company by a source, so naming it is enough there. */
export async function findSite(linked: ReadonlyArray<{ readonly site: string; readonly via: string }>, guesses: readonly string[], topic: Topic, read: (url: string) => Promise<PageResult>): Promise<FoundSite> {
  let failed = false;
  let refused = false;
  for (const c of [...new Map(linked.map((l) => [hostOf(l.site), l])).values()].slice(0, 4)) {
    const page = await read(c.site);
    if (page === null || page === "refused") { failed = true; refused ||= page === "refused"; continue; }
    if (namesCompany(page.text, topic.company)) return { home: page, via: c.via, linkedFailed: false, linkedRefused: false };
  }
  // A guess that lands on a host without the name is someone else's site by now (typesafe.com is akka.io). One whose address spells
  // the name (typesafe.ai) wins; of the rest, the closest does.
  const spelled = norm(topic.company).replace(/ /g, "");
  const labels = new Set(guesses.map((g) => hostOf(g).split(".")[0]!));
  const scored = (await Promise.all(guesses.map((g) => read(g)))).flatMap((p) => {
    const o = p !== null && p !== "refused" && hostOf(p.url).split(".").some((part) => labels.has(part)) ? overlap(p.text, topic) : null;
    return o && (o.known >= 2 || o.story >= 4) ? [{ page: p as Page, score: (hostOf((p as Page).url).replace(/[.-]/g, "") === spelled ? 1_000 : 0) + o.known * 5 + o.story }] : [];
  });
  const home = scored.reduce<{ page: Page; score: number } | null>((best, s) => (best && best.score >= s.score ? best : s), null)?.page ?? null;
  return { home, via: null, linkedFailed: failed, linkedRefused: refused };
}

/** The pages of the site worth reading, one per subject, best first. A subject is matched on the link's path or its text. */
const SUBJECTS: readonly RegExp[] = [
  /career|jobs|hiring|join[- ]us|work[- ]with[- ]us/i, /about|our[- ]story|mission/i, /\bteam\b|people|founders|leadership/i, /customers|case[- ]stud|stories/i,
  /raise|funding|series[- ][ab]\b|\bseed\b/i, /pricing|plans/i, /product|platform|how[- ]it[- ]works|features/i, /contact/i,
];
export const isCareersLink = (l: { readonly href: string; readonly text: string }): boolean => SUBJECTS[0]!.test(l.text) || SUBJECTS[0]!.test(new URL(l.href).pathname);

/** Up to 2 careers pages and one page for each other subject, on the company's own host only. */
export function ownPages(home: Page): { careers: string[]; others: string[] } {
  const host = hostOf(home.url);
  const links = home.links.filter((l) => sameSite(hostOf(l.href), host) && new URL(l.href).pathname !== new URL(home.url).pathname);
  const clean = (href: string): string => href.split("#")[0]!;
  const careers = [...new Set(links.filter(isCareersLink).map((l) => clean(l.href)))].slice(0, 2);
  const others: string[] = [];
  for (const subject of SUBJECTS.slice(1)) {
    const hit = links.map((l) => ({ url: clean(l.href), on: `${new URL(l.href).pathname.replace(/[/_]/g, " ")} ${l.text}` })).find((l) => subject.test(l.on) && !careers.includes(l.url) && !others.includes(l.url));
    if (hit) others.push(hit.url);
  }
  return { careers, others: others.slice(0, 7) };
}
