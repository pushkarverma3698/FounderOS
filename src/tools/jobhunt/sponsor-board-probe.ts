/**
 * FounderOS — probe IND sponsor names for bot-check-free ATS boards (T-100).
 *
 * Recruitee, Personio and Teamtailor boards are public and carry no bot check, so the apply lane can send there.
 * A slug derived from a sponsor name is only a guess: a board is kept when its OWN employer name normalises to
 * the sponsor's name (T-79), never on a 200 alone. BambooHR is not probed: its public list and detail JSON name
 * no employer (checked live 2026-12-14), so no hit could pass the employer-name rule.
 */

import { normCompany } from "./aggregator-board-match.js";
import { slugGuesses } from "./aggregator-name-guess.js";
import { getAdapter } from "./adapters/index.js";
import { stripLocale } from "./sponsor-aliases.js";
import type { FreeAts, FreeBoard } from "./free-boards.js";

export const PROBE_PLATFORMS: readonly FreeAts[] = ["recruitee", "personio", "teamtailor"];
export const PROBE_TIMEOUT_MS = 8_000;
export const THROTTLE_RETRIES = 2;
const MAX_BACKOFF_MS = 4_000;

/** Counts 429/503 answers so a run that was throttled reads "throttled", not "0 hits" (T-108). */
export const probeStats = { throttled: 0 };

export type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One GET that waits out a 429/503 (Retry-After, else 1s, 2s) and retries. Personio's CloudFront answers 429 with an
 * empty body when probed fast; reading that as "no board" made a whole run find 0 boards (T-108).
 */
export async function getWithBackoff(url: string, fetchImpl: typeof fetch, signal: AbortSignal, sleep: Sleep = realSleep): Promise<Response> {
  for (let attempt = 0; ; attempt++) {
    const res = await fetchImpl(url, { signal });
    if ((res.status !== 429 && res.status !== 503) || attempt >= THROTTLE_RETRIES) {
      if (res.status === 429 || res.status === 503) probeStats.throttled++;
      return res;
    }
    void res.body?.cancel();
    const wait = Number(res.headers.get("retry-after"));
    await sleep(Math.min(Number.isFinite(wait) && wait > 0 ? wait * 1000 : 1000 * 2 ** attempt, MAX_BACKOFF_MS));
  }
}

/** Legal-entity words stripped before slugging: none of them appear in a board token. */
const LEGAL_SUFFIXES =
  /\b(b\.?\s?v\.?|n\.?\s?v\.?|holding[s]?|group|nederland|the netherlands|netherlands|international|europe)\b\.?/gi;

/** The full name minus legal suffixes, dashed. One slug: a first-word fallback once matched the wrong company. */
export function strictSlug(companyName: string): string {
  return companyName
    .toLowerCase()
    .replace(LEGAL_SUFFIXES, " ")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** Slugs to try for one sponsor: the strict slug first, then the squashed and dashed guesses (T-58 slugGuesses). */
export function sponsorSlugs(name: string): string[] {
  const out: string[] = [];
  for (const s of [strictSlug(name), ...slugGuesses(name, null)]) if (s.length >= 2 && !out.includes(s)) out.push(s);
  return out;
}

export interface ProbeHit {
  readonly name: string; // the board's own employer name, never the register's
  readonly ats: FreeAts;
  readonly token: string;
}

/**
 * True when the board states an employer and it equals the sponsor after stripping legal-form (normCompany) and
 * trailing locale words (stripLocale) on both sides: "Netconomy GmbH" ~ "Netconomy Netherlands B.V.". Identity words
 * are never dropped, so "Blue" does not match "Blue Ocean Engineering B.V." (T-104).
 */
export function employerMatchesSponsor(employer: string | null | undefined, sponsor: string): boolean {
  const a = employer ? stripLocale(normCompany(employer)) : "";
  return a.length > 0 && a === stripLocale(normCompany(sponsor));
}

const META_SITE_NAME = /<meta\b[^>]*\bproperty=["']og:site_name["'][^>]*\bcontent=["']([^"']+)["']|<meta\b[^>]*\bcontent=["']([^"']+)["'][^>]*\bproperty=["']og:site_name["']/i;
const TITLE_TAG = /<title[^>]*>([^<]+)<\/title>/i;
const TITLE_NOISE = /^\s*(?:(?:jobs|careers|vacancies|vacatures)\s+(?:at|bij)\s+)|\s*[-|–—:]?\s*\b(?:jobs|careers|vacancies|vacatures|career|werken bij)\b.*$/i;

/** The employer a careers page names: og:site_name, else the <title> minus "Jobs"/"Careers" wording. */
export function careersPageEmployer(html: string): string | null {
  const og = META_SITE_NAME.exec(html);
  const site = (og?.[1] ?? og?.[2])?.trim();
  if (site) return site;
  const title = TITLE_TAG.exec(html)?.[1]?.replace(TITLE_NOISE, "").trim();
  return title ? title : null;
}

/** Personio feeds rarely fill <subcompany>: one extra free GET of the careers page names the employer instead. */
async function careersPageMatches(slug: string, sponsor: string, fetchImpl: typeof fetch, signal: AbortSignal, sleep: Sleep): Promise<string | null> {
  const res = await getWithBackoff(`https://${encodeURIComponent(slug)}.jobs.personio.com/`, fetchImpl, signal, sleep);
  if (!res.ok) {
    void res.body?.cancel();
    return null;
  }
  const employer = careersPageEmployer(await res.text());
  return employerMatchesSponsor(employer, sponsor) ? employer : null;
}

export async function probeSponsorBoard(
  sponsor: string,
  slug: string,
  ats: FreeAts,
  fetchImpl: typeof fetch = fetch,
  sleep: Sleep = realSleep,
): Promise<ProbeHit | null> {
  const adapter = getAdapter(ats);
  if (!adapter || slug.length < 2) return null;
  const board: FreeBoard = { name: sponsor, ats, token: slug, markets: [] };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await getWithBackoff(adapter.getBoardUrl(board), fetchImpl, controller.signal, sleep);
    if (!res.ok) {
      void res.body?.cancel();
      return null;
    }
    const payload: unknown = adapter.getWireFormat() === "xml" ? await res.text() : await res.json();
    let employer = adapter.employerName?.(payload) ?? null;
    if (!employer && ats === "personio") employer = await careersPageMatches(slug, sponsor, fetchImpl, controller.signal, sleep);
    if (!employerMatchesSponsor(employer, sponsor)) return null;
    if (adapter.listJobs(payload, board).length === 0) return null;
    return { name: employer as string, ats, token: slug };
  } catch {
    // allow-failopen: an unreachable, non-JSON or malformed guessed board is a miss; nothing is registered.
    return null;
  } finally {
    clearTimeout(timer);
  }
}
