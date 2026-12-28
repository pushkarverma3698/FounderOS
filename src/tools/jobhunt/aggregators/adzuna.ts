/**
 * FounderOS — Adzuna Netherlands aggregator adapter
 * ===================================================
 * Discover NL employers and roles the ATS boards miss, from the official
 * Adzuna API (free key, personal job search). Off unless ADZUNA_APP_ID and
 * ADZUNA_APP_KEY are both set.
 *
 * Terms (read 2026-12-28): official API only, no page scraping; listings are
 * labelled "Adzuna" (source name and tag) and keep their Adzuna link;
 * descriptions are snippets, so these jobs are for discovering employers, not
 * for applying.
 *
 * Endpoint: GET https://api.adzuna.com/v1/api/jobs/nl/search/{page}
 * Rate limit: shown in the Adzuna account; we make at most MAX_PAGES requests
 * per 6 hours, one per second.
 */

import type { AggregatorJob, AggregatorSource } from "./types.js";
import { childLogger } from "../../../infra/logger.js";

const log = childLogger({ module: "jobhunt:aggregator:adzuna" });

const MAX_PAGES = 4;
const RESULTS_PER_PAGE = 50;
const MAX_DAYS_OLD = 7;
/** IT only: an unfiltered NL feed is mostly non-tech roles that fail the title filter. */
const CATEGORY = "it-jobs";
const FETCH_TIMEOUT_MS = 15_000;
const PAGE_DELAY_MS = 1_000;
const COOLDOWN_MS = 6 * 60 * 60 * 1000;
const USER_AGENT = "founderos-aggregator/1.0 (+jobhunt)";

interface AdzunaJob {
  readonly id?: string | number;
  readonly title?: string;
  readonly company?: { readonly display_name?: string };
  readonly location?: { readonly display_name?: string };
  readonly category?: { readonly label?: string };
  readonly description?: string;
  readonly redirect_url?: string;
  readonly created?: string;
}

interface AdzunaResponse {
  readonly results?: readonly AdzunaJob[];
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** Adzuna titles carry <strong> highlight tags; strip them. */
function plain(text: string): string {
  return text.replace(/<[^>]*>/g, "").trim();
}

function toAggregatorJob(raw: AdzunaJob): AggregatorJob | null {
  const title = plain(raw.title ?? "");
  const company = (raw.company?.display_name ?? "").trim();
  const url = (raw.redirect_url ?? "").trim();
  if (title.length === 0 || company.length === 0 || url.length === 0) return null;

  let postedAt: Date | null = null;
  if (typeof raw.created === "string" && raw.created.length > 0) {
    const parsed = new Date(raw.created);
    postedAt = Number.isNaN(parsed.getTime()) ? null : parsed;
  }
  const category = (raw.category?.label ?? "").trim();

  return {
    title,
    company,
    url,
    location: (raw.location?.display_name ?? "").trim(),
    description: plain(raw.description ?? ""),
    postedAt,
    source: "adzuna",
    tags: category.length > 0 ? ["Adzuna", category] : ["Adzuna"],
  };
}

/** Why a page failed: the sweep records a throw from page 1 as a failure, so a bad key does not read as "no NL supply". */
type PageResult = { readonly ok: true; readonly data: AdzunaResponse } | { readonly ok: false; readonly why: string };

async function fetchPage(page: number, appId: string, appKey: string): Promise<PageResult> {
  const params = new URLSearchParams({
    app_id: appId,
    app_key: appKey,
    results_per_page: String(RESULTS_PER_PAGE),
    max_days_old: String(MAX_DAYS_OLD),
    sort_by: "date",
    category: CATEGORY,
  });
  const url = `https://api.adzuna.com/v1/api/jobs/nl/search/${page}?${params.toString()}`;
  try {
    const response = await fetch(url, {
      headers: { "User-Agent": USER_AGENT, Accept: "application/json" },
      signal: AbortSignal.timeout(FETCH_TIMEOUT_MS),
    });
    if (response.ok) return { ok: true, data: (await response.json()) as AdzunaResponse };
    // Never retry: a 429 means the account limit is hit, so stop and wait for the next cooldown.
    log.warn({ source: "adzuna", status: response.status, page }, "Adzuna HTTP error, stopping");
    return { ok: false, why: `HTTP ${response.status}${response.status === 401 || response.status === 403 ? " (check ADZUNA_APP_ID / ADZUNA_APP_KEY)" : ""}` };
  } catch (err) {
    // allow-failopen: the source returns what it has
    log.warn({ source: "adzuna", err: err instanceof Error ? err.message : String(err), page }, "Adzuna network error, stopping");
    return { ok: false, why: err instanceof Error ? err.message : String(err) };
  }
}

let lastFetchTime = 0;

/** Returns `null` when no key is set (source off) or while cooling down. Throws when page 1 fails (bad key, limit hit); the sweep records that as a failure. */
export function createAdzunaSource(): AggregatorSource {
  return {
    name: "adzuna",
    async fetchJobs(): Promise<readonly AggregatorJob[] | null> {
      const appId = (process.env.ADZUNA_APP_ID ?? "").trim();
      const appKey = (process.env.ADZUNA_APP_KEY ?? "").trim();
      if (appId.length === 0 || appKey.length === 0) return null;

      const now = Date.now();
      if (now - lastFetchTime < COOLDOWN_MS && process.env.NODE_ENV !== "test") return null;
      lastFetchTime = now;

      const jobs: AggregatorJob[] = [];
      for (let page = 1; page <= MAX_PAGES; page++) {
        const result = await fetchPage(page, appId, appKey);
        if (!result.ok) {
          // Page 1 failing is a failure to report; a later page failing keeps what we have.
          if (page === 1) throw new Error(`Adzuna request failed: ${result.why}`);
          break;
        }
        const response = result.data;
        if (!response.results || response.results.length === 0) break;
        for (const raw of response.results) {
          const job = toAggregatorJob(raw);
          if (job !== null) jobs.push(job);
        }
        if (response.results.length < RESULTS_PER_PAGE) break;
        if (page < MAX_PAGES) await sleep(process.env.NODE_ENV === "test" ? 1 : PAGE_DELAY_MS);
      }
      return jobs;
    },
  };
}
