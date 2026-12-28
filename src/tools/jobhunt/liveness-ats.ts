/**
 * T-61: liveness through each ATS's public posting JSON.
 *
 * Fetching the HTML page of a Greenhouse, Lever, Ashby or SmartRecruiters posting is slow and ambiguous (redirects,
 * soft-closed pages). Each platform answers "is this posting still published" with a small JSON call and a clean 404
 * when it is gone. Same asymmetry as liveness.ts: only a 404 (or, for Ashby, a board that lists everything but this
 * id) means expired; a timeout, a 429 or a 5xx is `unverifiable`, retried once first.
 */
import type { Liveness } from "./liveness.js";

export interface AtsApi {
  readonly platform: "greenhouse" | "lever" | "ashby" | "smartrecruiters";
  readonly api: string;
  /** Ashby only: the posting id to look for in the board listing. */
  readonly postingId: string;
}

const TIMEOUT_MS = 10_000;

/** The public posting API behind a posting URL, or null for a host this module does not know. */
export function atsApiFor(rawUrl: string): AtsApi | null {
  let u: URL;
  try {
    u = new URL(rawUrl);
  } catch {
    return null;
  }
  const host = u.hostname.toLowerCase();
  const seg = u.pathname.split("/").filter(Boolean);
  if (/(^|\.)greenhouse\.io$/.test(host) && seg.length >= 3 && seg[1] === "jobs" && /^\d+$/.test(seg[2] ?? "")) {
    return { platform: "greenhouse", api: `https://boards-api.greenhouse.io/v1/boards/${seg[0]}/jobs/${seg[2]}`, postingId: seg[2] ?? "" };
  }
  if ((host === "jobs.lever.co" || host === "jobs.eu.lever.co") && seg.length >= 2) {
    return { platform: "lever", api: `https://${host.replace("jobs.", "api.")}/v0/postings/${seg[0]}/${seg[1]}`, postingId: seg[1] ?? "" };
  }
  if (host === "jobs.ashbyhq.com" && seg.length >= 2) {
    return { platform: "ashby", api: `https://api.ashbyhq.com/posting-api/job-board/${seg[0]}`, postingId: (seg[1] ?? "").toLowerCase() };
  }
  if (host === "jobs.smartrecruiters.com" && seg.length >= 2) {
    const id = /^\d+/.exec(seg[1] ?? "")?.[0];
    if (id) return { platform: "smartrecruiters", api: `https://api.smartrecruiters.com/v1/companies/${seg[0]}/postings/${id}`, postingId: id };
  }
  return null;
}

type Attempt = { liveness: Liveness; detail: string; retry: boolean };

async function once(target: AtsApi): Promise<Attempt> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
  try {
    const res = await fetch(target.api, { headers: { Accept: "application/json" }, signal: controller.signal });
    if (res.status === 404 || res.status === 410) {
      // Ashby's board 404 means the board is gone or renamed, not that this posting closed.
      if (target.platform === "ashby") return { liveness: "unverifiable", detail: `Ashby board returned ${res.status}`, retry: false };
      return { liveness: "expired", detail: `${target.platform} API ${res.status}`, retry: false };
    }
    if (res.status === 200) {
      if (target.platform !== "ashby") {
        await res.body?.cancel().catch(() => undefined); // allow-failopen: an unreleased body is a leaked socket, not a verdict
        return { liveness: "live", detail: `${target.platform} API 200`, retry: false };
      }
      const body = (await res.json()) as { jobs?: Array<{ id?: string }> };
      // An empty list is as likely a glitch as a board that closed every role: never expire on it (T-68).
      if (!Array.isArray(body.jobs) || body.jobs.length === 0)
        return { liveness: "unverifiable", detail: "Ashby board returned no jobs", retry: false };
      const listed = body.jobs.some((j) => (j.id ?? "").toLowerCase() === target.postingId);
      return listed
        ? { liveness: "live", detail: "listed on the Ashby board", retry: false }
        : { liveness: "expired", detail: "no longer listed on the Ashby board", retry: false };
    }
    await res.body?.cancel().catch(() => undefined); // allow-failopen: an unreleased body is a leaked socket, not a verdict
    return { liveness: "unverifiable", detail: `${target.platform} API HTTP ${res.status}`, retry: res.status >= 500 || res.status === 429 };
  } catch (err) {
    return { liveness: "unverifiable", detail: (err as Error).message, retry: true };
  } finally {
    clearTimeout(timer);
  }
}

/** Check one ATS posting; null when the URL is not on a supported platform. One retry on a transient failure. */
export async function checkAtsPosting(
  url: string,
  opts: { retryDelayMs?: number } = {},
): Promise<{ liveness: Liveness; detail: string } | null> {
  const target = atsApiFor(url);
  if (!target) return null;
  let r = await once(target);
  if (r.retry) {
    await new Promise((resolve) => setTimeout(resolve, opts.retryDelayMs ?? 750));
    r = await once(target);
  }
  return { liveness: r.liveness, detail: r.detail };
}
