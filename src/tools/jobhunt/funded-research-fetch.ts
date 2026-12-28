/**
 * FounderOS - the safe page fetch for company research (T-135)
 * ============================================================
 * Web pages are untrusted data. This is the only way the research code reads one: public http(s) only, ports 80 and
 * 443 only, no credentials in the URL, no LinkedIn, every address the host resolves to must be public, every redirect
 * hop is checked again, 3 hops at most, 8 seconds and 1.5 MB of HTML at most, 300 KB of text kept. Scripts and styles are dropped, and emails and
 * phone numbers are removed before the text is returned, so nothing downstream can store them. Any failure is `null`
 * ("not found"), never an exception. The fetch and the DNS lookup are injected, so tests run offline.
 * Known gap: the name is resolved once here and again by fetch (DNS rebinding); the fetch is read-only and its text is only ever quoted.
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { decodeEntities } from "./funded-feeds.js";

/** Text kept from one page. */
export const MAX_PAGE_BYTES = 300_000;
/** Raw HTML read. Real articles carry 300 KB and more of inline styles before the first sentence (a 715 KB one, 2026-12-28). */
export const MAX_HTML_BYTES = 1_500_000;
const TIMEOUT_MS = 8_000;
const MAX_HOPS = 3;
const USER_AGENT = "FounderOS-research/1.0 (+read-only, one page per company)";

export interface PageLink { readonly href: string; readonly text: string }
export interface Page { readonly url: string; readonly text: string; readonly links: readonly PageLink[] }
export interface FetchDeps {
  readonly resolve: (host: string) => Promise<string[]>;
  readonly fetchImpl: (url: string, init: { headers: Record<string, string>; signal: AbortSignal; redirect: "manual" }) => Promise<{
    status: number; headers: { get(name: string): string | null }; text(): Promise<string>;
  }>;
}

export const realFetchDeps: FetchDeps = {
  resolve: async (host) => (await lookup(host, { all: true })).map((a) => a.address),
  fetchImpl: async (url, init) => {
    const res = await fetch(url, init);
    // Read at most MAX_HTML_BYTES from the wire, then stop: a huge body is cut, never buffered whole.
    const text = async (): Promise<string> => {
      const reader = res.body?.getReader();
      if (!reader) return "";
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (size < MAX_HTML_BYTES) {
        const { done, value } = await reader.read();
        if (done || !value) break;
        chunks.push(value);
        size += value.byteLength;
      }
      await reader.cancel().catch(() => undefined); // allow-failopen: the body is already read as far as needed
      return Buffer.concat(chunks).toString("utf8");
    };
    return { status: res.status, headers: res.headers, text };
  },
};

/** False for loopback, private, link-local, carrier-grade NAT, unspecified and mapped-to-private addresses. */
export function isPublicIp(ip: string): boolean {
  const v4 = ip.toLowerCase().startsWith("::ffff:") ? ip.slice(7) : ip;
  if (isIP(v4) === 4) {
    const [a, b] = v4.split(".").map(Number) as [number, number];
    return !(a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || a >= 224);
  }
  if (isIP(ip) === 6) return !(/^(::1?|f[cd][0-9a-f]{2}:|fe[89ab][0-9a-f]:|ff)/i.test(ip) || ip === "::");
  return false;
}

/** The parsed URL when it may be fetched at all, else null. LinkedIn is never opened. */
export function checkUrl(raw: string): URL | null {
  let u: URL;
  try { u = new URL(raw); } catch { return null; } // allow-failopen: an unparseable URL is simply not fetched
  if ((u.protocol !== "http:" && u.protocol !== "https:") || u.username || u.password) return null;
  if (u.port && u.port !== "80" && u.port !== "443") return null;
  const host = u.hostname.toLowerCase().replace(/^\[|\]$/g, "");
  if (host === "localhost" || /\.(local|localhost|internal|lan|home|corp)$/.test(host) || !host.includes(".") && isIP(host) === 0) return null;
  if (host === "linkedin.com" || host.endsWith(".linkedin.com")) return null;
  if (isIP(host) !== 0 && !isPublicIp(host)) return null;
  return u;
}

// Every quantifier is bounded, so a hostile page cannot make these backtrack (a 300 KB run of one character is fast).
const PHONE = /\+?\d[\d\s().\-/]{7,40}\d/g;
const EMAIL = /[A-Za-z0-9._%+-]{1,64}@[A-Za-z0-9.-]{1,255}\.[A-Za-z]{2,24}/g;
/** Emails and phone-like numbers (9 or more digits) removed; dates and amounts stay. */
export function redactContacts(text: string): string {
  return text.replace(EMAIL, " ").replace(PHONE, (m) => (m.replace(/\D/g, "").length >= 9 ? " " : m)).replace(/@/g, " ");
}

const squashSpace = (s: string): string => s.replace(/\s+/g, " ").trim();
const SKIP_BLOCKS = ["script", "style", "noscript", "template", "svg"] as const;
const MAX_TAG_CHARS = 2_000;

/**
 * Pure: HTML to cleaned text plus the http(s) links on it (mailto: and tel: are dropped). One left-to-right scan:
 * every search for ">" or a closing marker is remembered, so the work is linear however odd the page is. A script,
 * style or comment that never closes drops the rest of the page.
 */
export function htmlToPage(url: string, rawHtml: string): Page {
  const html = rawHtml.slice(0, MAX_HTML_BYTES);
  const lower = html.replace(/[A-Z]/g, (c) => String.fromCharCode(c.charCodeAt(0) + 32)); // ASCII only: indexes must line up with `html`
  const out: string[] = [];
  const links: PageLink[] = [];
  let anchor: { href: string; label: string } | null = null;
  let nextGt = -2; // -2: not searched yet, -1: no ">" left anywhere
  let i = 0;
  const push = (t: string): void => {
    out.push(t);
    if (anchor && anchor.label.length < 400) anchor.label += t.slice(0, 400);
  };
  while (i < html.length) {
    const lt = html.indexOf("<", i);
    if (lt < 0) { push(html.slice(i)); break; }
    if (lt > i) push(html.slice(i, lt));
    if (lower.startsWith("<!--", lt)) {
      const end = lower.indexOf("-->", lt + 4);
      if (end < 0) break;
      i = end + 3; push(" "); continue;
    }
    const skip = SKIP_BLOCKS.find((n) => lower.startsWith(`<${n}`, lt) && !/[a-z0-9]/.test(lower[lt + n.length + 1] ?? ""));
    if (skip) {
      const end = lower.indexOf(`</${skip}`, lt + 1);
      if (end < 0) break;
      const close = html.indexOf(">", end);
      if (close < 0) break;
      i = close + 1; push(" "); continue;
    }
    if (nextGt !== -1 && nextGt < lt) nextGt = html.indexOf(">", lt);
    if (nextGt < 0 || nextGt - lt > MAX_TAG_CHARS) { i = lt + 1; push(" "); continue; }
    const tag = html.slice(lt, nextGt + 1);
    i = nextGt + 1;
    push(" ");
    if (/^<a[\s]/i.test(tag)) {
      const m = /href\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
      anchor = m ? { href: m[1] ?? m[2] ?? "", label: "" } : null;
    } else if (/^<\/a[\s>]/i.test(tag) && anchor) {
      try {
        const abs = new URL(decodeEntities(anchor.href.trim()), url);
        if ((abs.protocol === "http:" || abs.protocol === "https:") && links.length < 400) links.push({ href: abs.href, text: squashSpace(redactContacts(decodeEntities(anchor.label))).slice(0, 120) });
      } catch { /* allow-failopen: a malformed href is not a link */ }
      anchor = null;
    }
  }
  return { url, text: squashSpace(redactContacts(decodeEntities(out.join("")))).slice(0, MAX_PAGE_BYTES), links };
}

async function publicHost(u: URL, deps: FetchDeps): Promise<boolean> {
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0) return isPublicIp(host);
  const addresses = await deps.resolve(host);
  return addresses.length > 0 && addresses.every(isPublicIp);
}

/** "refused": the site said no (401, 403, 429, 5xx) or did not answer. It may work later, so it is not the same as null. */
export type PageResult = Page | null | "refused";

/** One page; null for anything that is not a plain public HTML page; "refused" when it could not be read right now. Never throws. */
export async function fetchPage(rawUrl: string, deps: FetchDeps = realFetchDeps): Promise<PageResult> {
  try {
    let url = rawUrl;
    for (let hop = 0; hop <= MAX_HOPS; hop += 1) {
      const u = checkUrl(url);
      if (!u || !(await publicHost(u, deps))) return null;
      const res = await deps.fetchImpl(u.href, { headers: { "User-Agent": USER_AGENT, Accept: "text/html" }, signal: AbortSignal.timeout(TIMEOUT_MS), redirect: "manual" });
      if (res.status >= 300 && res.status < 400) {
        const next = res.headers.get("location");
        if (!next) return null;
        url = new URL(next, u).href;
        continue;
      }
      if ([401, 403, 429].includes(res.status) || res.status >= 500) return "refused";
      if (res.status !== 200 || !/^(text\/html|application\/xhtml)/i.test(res.headers.get("content-type") ?? "")) return null;
      return htmlToPage(u.href, await res.text());
    }
    return null;
  } catch {
    return "refused"; // allow-failopen: a timeout or network error means "could not be read", retried later
  }
}
