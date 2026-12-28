/**
 * FounderOS — posting liveness
 * ============================
 * Dedupe answers "have I seen this before". It does not answer "is this real and
 * still open" — and in every view the pipeline renders, a job filled three weeks
 * ago is indistinguishable from one posted this morning.
 *
 * The founder's constraint, verbatim (2026-07-31): *"We need to act upon real
 * and verified data not just deduping it."*
 *
 * THREE OUTCOMES, NOT TWO. `unverifiable` exists because the alternative is to
 * fold network failures into `expired`, and those two errors are not symmetric:
 *   · calling a dead job live  → the founder wastes one application
 *   · calling a live job dead  → the role disappears from the brief, silently,
 *                                and nothing anywhere records that it did
 * The second is the failure that compounds, so ambiguity resolves toward keeping
 * the row and saying so out loud.
 *
 * Verification runs on the RANKED SHORTLIST only, never the whole pipeline. The
 * shortlist is a handful of rows, so it is cheap, and it is the exact place a
 * wrong answer costs the most.
 */

import { isAdzunaUrl } from "./aggregator-apply-url.js";
import { childLogger } from "../../infra/logger.js";
import { mapWithConcurrencyLimit } from "../../core/concurrency.js";
import { checkAtsPosting } from "./liveness-ats.js";
import { lookupJobKeys, type JobKeyStatus } from "./indeed-source.js";
import { INDEED_SOURCE } from "./indeed-source.js";

const log = childLogger({ module: "jobhunt:liveness" });

export type Liveness = JobKeyStatus;

/** How long to wait on one posting URL before calling it unverifiable. */
const URL_CHECK_TIMEOUT_MS = 10_000;

/**
 * Copy an ATS renders on a closed posting it still serves with HTTP 200.
 *
 * Deliberately literal full sentences, not keywords: "closed" or "filled" alone
 * match navigation chrome on nearly every board.
 */
const SOFT_CLOSE_PHRASES = [
  "this job has been closed",
  "this job is no longer available",
  "job posting has expired",
  "no longer accepting applications",
  "position is closed",
  "this position has been filled",
] as const;

/** How much of a posting page to scan for soft-close copy. */
const SOFT_CLOSE_SCAN_CHARS = 15_000;

/**
 * Cap on simultaneous URL checks.
 *
 * These are independent GETs against unrelated third-party ATS hosts, so
 * there is no correctness reason to serialize them. But they are bounded, not
 * unbounded: several targets in one shortlist commonly land on the SAME ATS
 * host (one platform serves many companies), and firing dozens of requests at
 * one host in a single burst reads as abuse to that host's own rate limiter —
 * which turns a genuinely live posting into `unverifiable` and defeats the
 * entire purpose of checking. 6 clears a full verification budget in a
 * handful of rounds without looking like a scraper to any one host.
 */
export const URL_CHECK_CONCURRENCY = 6;

export interface LivenessTarget {
  readonly id: string;
  readonly url: string | null;
  readonly source: string;
  /** Indeed's job key, when the row came from Indeed. */
  readonly externalId?: string | null;
}

export interface LivenessResult {
  readonly id: string;
  readonly liveness: Liveness;
  /** Why, in the founder's words — recorded on the row so nothing vanishes unexplained. */
  readonly reason: string;
}

/**
 * Classify an HTTP response into a liveness verdict.
 *
 * Pure, so the whole decision table is unit-testable without a network.
 *
 * 404/410 are the honest "gone" signals. A 3xx is NOT treated as gone: many ATS
 * platforms redirect a live posting to a canonical URL, and reading that as a
 * closure would expire half the pipeline. 5xx and 429 are the site's problem,
 * not the job's.
 */
export function classifyResponse(input: { status: number; requestedUrl: string; finalUrl: string; redirected: boolean }): Liveness {
  const { status, requestedUrl, finalUrl, redirected } = input;

  if (redirected) {
    try {
      const finalUrlObj = new URL(finalUrl);
      const reqUrlObj = new URL(requestedUrl);

      // Explicit error/expired markers
      const errorMarkers = ["error=true", "/not-found", "/expired"];
      if (errorMarkers.some((marker) => finalUrl.includes(marker))) {
        return "expired";
      }

      // If it redirects to the board root, listing, or search page without the specific job identifier
      // A heuristic: if the original path had multiple segments, and final drops them
      // For ATS, if final path is exactly "/", "/jobs", "/careers", or the hostname is different
      const finalPath = finalUrlObj.pathname.replace(/\/$/, "");
      if (finalPath === "" || finalPath === "/jobs" || finalPath === "/careers") {
        return "expired";
      }
      
      // If the final URL still contains the requested URL's last path segment, it's a canonicalization
      const reqSegments = reqUrlObj.pathname.split("/").filter(Boolean);
      if (reqSegments.length > 0) {
        const lastSegment = reqSegments[reqSegments.length - 1];
        if (lastSegment && finalUrlObj.pathname.includes(lastSegment)) {
          return "live";
        }
      }
      
      // Otherwise it's ambiguous
      return "unverifiable";
    } catch {
      return "unverifiable";
    }
  }

  if (status === 404 || status === 410) return "expired";
  if (status >= 200 && status < 400) return "live";
  return "unverifiable";
}

/** Human-readable reason for a verdict, kept next to the verdict that produced it. */
export function livenessReason(liveness: Liveness, detail: string): string {
  if (liveness === "expired") return `Posting is gone: ${detail}`;
  if (liveness === "live") return `Confirmed still open: ${detail}`;
  return `Could not confirm still open (${detail}) — kept on the list; this is NOT evidence it closed.`;
}

/**
 * Check one posting URL.
 *
 * GET rather than HEAD: several ATS platforms answer HEAD with 405 while serving
 * the page fine, which would make a perfectly live posting unverifiable.
 */
async function checkUrl(url: string): Promise<{ liveness: Liveness; detail: string }> {
  // Adzuna terms: official API only. Never fetch its listing pages.
  if (isAdzunaUrl(url)) return { liveness: "unverifiable", detail: "Adzuna listing page, not fetched (API terms)" };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), URL_CHECK_TIMEOUT_MS);
  try {
    const response = await fetch(url, {
      method: "GET",
      headers: {
        "User-Agent":
          "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/128.0.0.0 Safari/537.36",
        Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
      },
      signal: controller.signal,
      redirect: "follow",
    });
    let liveness = classifyResponse({
      status: response.status,
      requestedUrl: url,
      finalUrl: response.url,
      redirected: response.redirected,
    });

    // Soft-404 scan: an ATS that answers 200 for a closed posting is common, and
    // the status alone cannot see it. The scan is EVIDENCE, not a verdict.
    //
    // The match runs over raw HTML, which on a real board page also carries
    // related-role widgets, JSON-LD for other postings, and template copy — so a
    // hit is ambiguous about WHICH role it describes. Per the header, ambiguity
    // resolves toward keeping the row and saying so out loud, which means
    // `unverifiable` (row survives, founder is told what was seen), never
    // `expired` (row leaves the brief silently). Downgrading here costs at most
    // one wasted application; the other direction loses a live role forever.
    //
    // Cost of the scan: this is the one path that reads a body rather than
    // cancelling it, so a live HTML posting is downloaded in full before the
    // slice. Bounded by URL_CHECK_CONCURRENCY pages in flight and by the timeout
    // above, which stays armed until the `finally` — but it is not free, and it
    // is why the scan is gated on `live` + text/html rather than run always.
    if (liveness === "live" && (response.headers.get("content-type") ?? "").includes("text/html")) {
      try {
        const bodyText = (await response.text()).slice(0, SOFT_CLOSE_SCAN_CHARS).toLowerCase();
        const matched = SOFT_CLOSE_PHRASES.find((phrase) => bodyText.includes(phrase));
        if (matched) {
          return {
            liveness: "unverifiable",
            detail: `HTTP 200, but the page says "${matched}" (${response.url}) — check it before applying`,
          };
        }
      } catch {
        // A body we could not read is not evidence about the posting. Release
        // the socket and fall through to the status-only verdict rather than
        // inventing a closure.
        await releaseBody(response);
      }
      return { liveness, detail: `HTTP ${response.status} (redirected: ${response.redirected}, final: ${response.url})` };
    }

    const verdict = { liveness, detail: `HTTP ${response.status} (redirected: ${response.redirected}, final: ${response.url})` };
    await releaseBody(response);
    return verdict;
  } catch (err) {
    return { liveness: "unverifiable", detail: (err as Error).message };
  } finally {
    clearTimeout(timer);
  }
}

/** Discard a response body without letting that failure change the verdict. */
async function releaseBody(response: Response): Promise<void> {
  try {
    await response.body?.cancel();
  } catch {
    // A body we could not release is a leaked socket at worst. Letting the
    // failure reach the caller's catch would turn a CONFIRMED-OPEN posting into
    // `unverifiable`, which is the asymmetric, expensive direction this whole
    // module is built to avoid — see the header.
  }
}

// The bounded pool this used to define privately now lives in core/concurrency.ts:
// the free board lane needed the identical guarantees (input-order results, a
// hard cap on in-flight requests to third-party hosts) and two copies of a
// scheduling primitive drift. Re-exported so existing import sites and tests
// keep resolving here.
export { mapWithConcurrencyLimit };

/**
 * Verify a shortlist.
 *
 * Indeed rows go through the actor's `jobKeys` lookup, which reports `expired`
 * directly. Everything else is checked by fetching its posting URL. A row with
 * no URL and no job key is `unverifiable` — there is nothing to check, and
 * saying so is better than assuming either answer.
 *
 * The per-target work below runs through a bounded pool (URL_CHECK_CONCURRENCY)
 * rather than one at a time — see that constant for why it is bounded at all.
 */
export async function verifyLiveness(
  targets: readonly LivenessTarget[],
): Promise<LivenessResult[]> {
  if (targets.length === 0) return [];

  const indeedTargets = targets.filter(
    (t) => t.source === INDEED_SOURCE && typeof t.externalId === "string" && t.externalId.length > 0,
  );
  const keyStatuses = await lookupJobKeys(indeedTargets.map((t) => t.externalId as string));

  const results = await mapWithConcurrencyLimit<LivenessTarget, LivenessResult>(
    targets,
    URL_CHECK_CONCURRENCY,
    async (target) => {
      if (target.source === INDEED_SOURCE && target.externalId) {
        const status = keyStatuses.get(target.externalId) ?? "unverifiable";
        return {
          id: target.id,
          liveness: status,
          reason: livenessReason(status, `Indeed job key ${target.externalId}`),
        };
      }

      if (!target.url || target.url.trim().length === 0) {
        return {
          id: target.id,
          liveness: "unverifiable",
          reason: livenessReason("unverifiable", "no posting URL was recorded"),
        };
      }

      // A supported ATS answers from its public JSON (T-61); anything else is fetched as a page.
      const { liveness, detail } = (await checkAtsPosting(target.url)) ?? (await checkUrl(target.url));
      return { id: target.id, liveness, reason: livenessReason(liveness, detail) };
    },
  );

  log.info(
    {
      checked: results.length,
      live: results.filter((r) => r.liveness === "live").length,
      expired: results.filter((r) => r.liveness === "expired").length,
      unverifiable: results.filter((r) => r.liveness === "unverifiable").length,
    },
    "Liveness verification complete",
  );
  return results;
}
