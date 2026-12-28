/**
 * FounderOS - the publisher's URL behind a Google News link (T-135)
 * ==================================================================
 * A Google News RSS link does not redirect: it answers 200 with a Google page, so research that opens it reads no
 * article at all (first live run, 2026-12-28: 3 empty briefs out of 3). The page carries a signature and a timestamp
 * near its end (~590 KB in); Google's own page posts them back and gets the publisher's URL. This does the same two
 * requests. The endpoint is undocumented, so any surprise is null and the caller treats it as "try again later".
 * The URL that comes back is untrusted: the caller still puts it through `fetchPage` and all its checks.
 */

import { childLogger } from "../../infra/logger.js";
import { cappedText } from "./funded-research-fetch.js";

const log = childLogger({ module: "funded-gnews" });

const ORIGIN = "https://news.google.com";
const LOCALE = "hl=en-US&gl=US&ceid=US:en";
const TIMEOUT_MS = 10_000;

type FetchLike = (url: string, init: { method?: string; headers: Record<string, string>; body?: string; signal: AbortSignal; redirect: "manual" }) => Promise<{ ok: boolean; status: number; text(): Promise<string> }>;

/** From Europe the article page goes through Google's consent host and straight back, so those two hosts are followed. */
const HOPS = new Set([ORIGIN, "https://consent.google.com"]);
const MAX_HOPS = 4;

/** Follows a GET redirect only between Google's own two hosts; one to anywhere else stays an HTTP 30x, a failure. */
export async function fetchGoogle(url: string, init: Parameters<FetchLike>[1], get: typeof fetch = fetch): ReturnType<FetchLike> {
  let at = url;
  let res = await get(at, init);
  for (let hop = 0; hop < MAX_HOPS && res.status >= 300 && res.status < 400 && init.method === undefined; hop += 1) {
    const next = new URL(res.headers.get("location") ?? "", at);
    if (!HOPS.has(next.origin)) break;
    at = next.href;
    res = await get(at, init);
  }
  return { ok: res.ok, status: res.status, text: () => cappedText(res) };
}

/** The article id when `raw` is a Google News article link, else null. */
export function googleNewsId(raw: string): string | null {
  return /^https:\/\/news\.google\.com\/(?:rss\/)?articles\/([A-Za-z0-9_-]{10,2000})(?:[?#]|$)/.exec(raw)?.[1] ?? null;
}

/** Pure: the URL in a batchexecute reply, or null. The reply is `)]}'`, a blank line, then JSON. */
export function parseResolved(body: string): string | null {
  try {
    const rows = JSON.parse(body.slice(body.indexOf("[["))) as unknown[][];
    const payload = rows.find((r) => r[1] === "Fbv4je")?.[2];
    if (typeof payload !== "string") return null;
    const url = (JSON.parse(payload) as unknown[])[1];
    return typeof url === "string" && /^https?:\/\//i.test(url) && googleNewsId(url) === null ? url : null;
  } catch {
    return null; // allow-failopen: a reply in another shape holds no URL; the caller logs it and retries later
  }
}

/** The publisher's URL, or null when Google did not give one. Never throws. */
export async function resolveGoogleNews(id: string, fetchImpl: FetchLike = fetchGoogle): Promise<string | null> {
  const headers = { "User-Agent": "Mozilla/5.0" };
  try {
    const page = await fetchImpl(`${ORIGIN}/rss/articles/${id}?${LOCALE}`, { headers, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "manual" });
    if (!page.ok) throw new Error(`article page HTTP ${page.status}`);
    const html = await page.text();
    const signature = /data-n-a-sg="([^"]+)"/.exec(html)?.[1];
    const timestamp = /data-n-a-ts="(\d+)"/.exec(html)?.[1];
    if (!signature || !timestamp) throw new Error("no signature on the article page");
    const request = JSON.stringify(["garturlreq", [["X", "X", ["X", "X"], null, null, 1, 1, "US:en", null, 1, null, null, null, null, null, 0, 1], "X", "X", 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0], id, Number(timestamp), signature]);
    const reply = await fetchImpl(`${ORIGIN}/_/DotsSplashUi/data/batchexecute`, {
      method: "POST",
      headers: { ...headers, "Content-Type": "application/x-www-form-urlencoded;charset=UTF-8" },
      body: new URLSearchParams({ "f.req": JSON.stringify([[["Fbv4je", request, null, "generic"]]]) }).toString(),
      signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "manual",
    });
    if (!reply.ok) throw new Error(`resolve HTTP ${reply.status}`);
    const url = parseResolved(await reply.text());
    if (!url) throw new Error("no URL in the reply");
    return url;
  } catch (err) {
    log.warn({ err: String(err).slice(0, 200) }, "Google News link could not be resolved"); // allow-failopen: null means "could not be read", retried later
    return null;
  }
}
