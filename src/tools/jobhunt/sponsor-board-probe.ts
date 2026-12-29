/**
 * FounderOS — probe IND sponsor names for bot-check-free ATS boards (T-100).
 *
 * Recruitee, Personio and Teamtailor boards are probed by `scripts/probe-sponsor-boards.ts` (`PROBE_PLATFORMS`).
 * BambooHR is probed separately via `scripts/jobhunt-import-sponsor-boards.ts --probe-sponsors` at concurrency 2 with
 * 1 s stagger (T-100). A slug derived from a sponsor name is only a guess: a board is kept when its OWN employer
 * name normalises to the sponsor's name (T-79), never on a 200 alone. BambooHR's public list and detail JSON name
 * no employer (checked live 2026-12-14), so after a non-empty /careers/list response the probe checks its public
 * /careers/ HTML page for og:site_name or <title> under the same employer-name rule.
 */

import { mapWithConcurrencyLimit } from "../../core/concurrency.js";
import { normCompany } from "./aggregator-board-match.js";
import { slugGuesses } from "./aggregator-name-guess.js";
import { hiresInNetherlands, type VerifiedBoard } from "./board-import-run.js";
import type { CandidateBoard } from "./board-import.js";
import { getAdapter } from "./adapters/index.js";
import { stripLocale } from "./sponsor-aliases.js";
import type { FreeAts, FreeBoard } from "./free-boards.js";

export const PROBE_PLATFORMS: readonly FreeAts[] = ["recruitee", "personio", "teamtailor"];
export const PROBE_TIMEOUT_MS = 8_000;
export const THROTTLE_RETRIES = 2;
/** Max concurrent requests for the `--probe-sponsors` BambooHR mode (T-100). */
export const SPONSOR_PROBE_CONCURRENCY = 2;
/** Minimum gap between dispatched requests in `--probe-sponsors` mode (T-100). */
export const SPONSOR_PROBE_STAGGER_MS = 1_000;
const MAX_BACKOFF_MS = 4_000;

/** Counts 429/503 answers so a run that was throttled reads "throttled", not "0 hits" (T-108). */
export const probeStats = { throttled: 0 };

export type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * One GET that waits out a 429/503 (Retry-After, else 1s, 2s) and retries. Personio's CloudFront answers 429 with an
 * empty body when probed fast; reading that as "no board" made a whole run find 0 boards (T-108).
 */
export async function getWithBackoff(
  url: string,
  fetchImpl: typeof fetch,
  signal: AbortSignal,
  sleep: Sleep = realSleep,
  redirect?: RequestInit["redirect"],
): Promise<Response> {
  const init: RequestInit = redirect ? { signal, redirect } : { signal };
  for (let attempt = 0; ; attempt++) {
    const res = await fetchImpl(url, init);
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

/** Slugs to try for one sponsor on a specific platform. BambooHR subdomains are alphanumeric only (0/436 carry hyphens). */
export function sponsorSlugsForPlatform(name: string, ats: FreeAts): string[] {
  if (ats !== "bamboohr") return sponsorSlugs(name);
  const out: string[] = [];
  const candidates = [strictSlug(name).replace(/-/g, ""), ...slugGuesses(name, null)];
  for (const s of candidates) if (s.length >= 2 && !s.includes("-") && !out.includes(s)) out.push(s);
  return out;
}

export interface ProbeHit {
  readonly name: string; // the board's own employer name, never the register's
  readonly ats: FreeAts;
  readonly token: string;
}

export interface ProbeJob {
  readonly name: string;
  readonly slug: string;
  readonly ats: FreeAts;
}

/** Derive deduplicated probe jobs for sponsors not already covered by any existing board (reuses slugGuesses). */
export function buildSponsorProbeJobs(
  sponsors: readonly string[],
  existing: readonly FreeBoard[],
  platforms: readonly FreeAts[],
): ProbeJob[] {
  const known = new Set(existing.map((b) => `${b.ats}:${b.token.toLowerCase()}`));
  const coveredSponsors = new Set(existing.map((b) => stripLocale(normCompany(b.name))).filter(Boolean));
  const seen = new Set<string>();
  const jobs: ProbeJob[] = [];
  for (const name of sponsors) {
    const sponsorKey = stripLocale(normCompany(name));
    if (sponsorKey && coveredSponsors.has(sponsorKey)) continue;
    for (const ats of platforms) {
      for (const slug of sponsorSlugsForPlatform(name, ats)) {
        const key = `${ats}:${slug}`;
        if (known.has(key) || seen.has(`${key}|${name}`)) continue;
        seen.add(`${key}|${name}`);
        jobs.push({ name, slug, ats });
      }
    }
  }
  return jobs;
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

export async function runSponsorProbe(
  jobs: readonly ProbeJob[],
  existing: readonly FreeBoard[],
  opts: {
    readonly concurrency: number;
    readonly staggerMs?: number;
    readonly onHit?: (hit: ProbeHit, job: ProbeJob) => void;
    readonly onProgress?: (done: number, total: number, hits: number) => void;
    readonly probeImpl?: typeof probeSponsorBoard;
  },
): Promise<Array<{ readonly hit: ProbeHit; readonly job: ProbeJob }>> {
  const known = new Set(existing.map((b) => `${b.ats}:${b.token.toLowerCase()}`));
  const found: Array<{ readonly hit: ProbeHit; readonly job: ProbeJob }> = [];
  const probe = opts.probeImpl ?? probeSponsorBoard;
  let done = 0;
  await mapWithConcurrencyLimit(
    jobs,
    opts.concurrency,
    async (job) => {
      const hit = await probe(job.name, job.slug, job.ats);
      done++;
      const key = hit ? `${hit.ats}:${hit.token.toLowerCase()}` : "";
      if (hit && !known.has(key)) {
        known.add(key);
        found.push({ hit, job });
        opts.onHit?.(hit, job);
      }
      opts.onProgress?.(done, jobs.length, found.length);
      return null;
    },
    opts.staggerMs ?? 0,
  );
  return found;
}

/**
 * A name match is not a country. Keep only probe hits whose board lists a Dutch vacancy now (same rule as the
 * corpus import, `hiresInNetherlands`); the rest are returned so the caller can print why they were dropped.
 */
export async function keepNlHits(
  found: ReadonlyArray<{ readonly hit: ProbeHit; readonly job: ProbeJob }>,
  verify: (candidates: readonly CandidateBoard[]) => Promise<readonly VerifiedBoard[]>,
): Promise<{ kept: VerifiedBoard[]; dropped: VerifiedBoard[] }> {
  const candidates: CandidateBoard[] = found.map(({ hit, job }) => ({ name: hit.name, ats: hit.ats, token: hit.token, matchedSponsor: job.name }));
  const verified = await verify(candidates);
  return { kept: verified.filter(hiresInNetherlands), dropped: verified.filter((v) => !hiresInNetherlands(v)) };
}

const BAMBOOHR_SUFFIX = /\s*[-|–—:]\s*bamboohr\s*$/i;

function decodeHtmlEntities(raw: string): string {
  return raw
    .replace(/&quot;/gi, '"')
    .replace(/&#0?39;|&apos;/gi, "'")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&nbsp;/gi, " ")
    .replace(/&amp;/gi, "&");
}

function stripBambooBrand(raw: string): string | null {
  const cleaned = decodeHtmlEntities(raw).replace(BAMBOOHR_SUFFIX, "").trim();
  return cleaned && cleaned.toLowerCase() !== "bamboohr" ? cleaned : null;
}

/** BambooHR's public JSON names no employer: read og:site_name, falling back to <title> when absent or just "BambooHR". */
function bamboohrCareersPageEmployer(html: string): string | null {
  const og = META_SITE_NAME.exec(html);
  const site = (og?.[1] ?? og?.[2])?.trim();
  if (site) {
    const fromSite = stripBambooBrand(site);
    if (fromSite) return fromSite;
  }
  const title = TITLE_TAG.exec(html)?.[1]?.replace(TITLE_NOISE, "").trim();
  return title ? stripBambooBrand(title) : null;
}

async function bamboohrCareersPageMatches(slug: string, sponsor: string, fetchImpl: typeof fetch, signal: AbortSignal, sleep: Sleep): Promise<string | null> {
  const res = await getWithBackoff(`https://${encodeURIComponent(slug)}.bamboohr.com/careers/`, fetchImpl, signal, sleep);
  if (!res.ok) {
    void res.body?.cancel();
    return null;
  }
  const employer = bamboohrCareersPageEmployer(await res.text());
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
    // Missing or private BambooHR tenants 302 to www.bamboohr.com or /login.php; skip downloading those HTML pages.
    const redirect: RequestInit["redirect"] = ats === "bamboohr" ? "manual" : undefined;
    const res = await getWithBackoff(adapter.getBoardUrl(board), fetchImpl, controller.signal, sleep, redirect);
    if (!res.ok) {
      void res.body?.cancel();
      return null;
    }
    const payload: unknown = adapter.getWireFormat() === "xml" ? await res.text() : await res.json();
    let employer = adapter.employerName?.(payload) ?? null;
    if (!employer && ats === "personio") employer = await careersPageMatches(slug, sponsor, fetchImpl, controller.signal, sleep);
    if (!employer && ats === "bamboohr") {
      if (adapter.listJobs(payload, board).length === 0) return null;
      employer = await bamboohrCareersPageMatches(slug, sponsor, fetchImpl, controller.signal, sleep);
    }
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
