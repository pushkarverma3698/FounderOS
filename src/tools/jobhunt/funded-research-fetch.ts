/**
 * FounderOS - the safe page fetch for company research (T-135)
 * ============================================================
 * Web pages are untrusted data. This is the only way the research code reads one: public http(s) only, ports 80 and
 * 443 only, no credentials in the URL, no LinkedIn, every address the host resolves to must be public, every redirect
 * hop is checked again, 3 hops at most, 8 seconds and 300 KB at most. Scripts and styles are dropped, and emails and
 * phone numbers are removed before the text is returned, so nothing downstream can store them. Any failure is `null`
 * ("not found"), never an exception. The fetch and the DNS lookup are injected, so tests run offline.
 * Known gap: the name is resolved once here and again by fetch (DNS rebinding); the fetch is read-only and its text is only ever quoted.
 */

import { lookup } from "node:dns/promises";
import { isIP } from "node:net";
import { decodeEntities } from "./funded-feeds.js";

export const MAX_PAGE_BYTES = 300_000;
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
    // Read at most 2 x MAX_PAGE_BYTES from the wire, then stop: a huge body is cut, never buffered whole.
    const text = async (): Promise<string> => {
      const reader = res.body?.getReader();
      if (!reader) return "";
      const chunks: Uint8Array[] = [];
      let size = 0;
      while (size < MAX_PAGE_BYTES * 2) {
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

const PHONE = /\+?\d[\d\s().\-/]{7,}\d/g;
const EMAIL = /[^\s<>"'()]+@[^\s<>"'()]+\.[a-z]{2,}/gi;
/** Emails and phone-like numbers (9 or more digits) removed; dates and amounts stay. */
export function redactContacts(text: string): string {
  return text.replace(EMAIL, " ").replace(PHONE, (m) => (m.replace(/\D/g, "").length >= 9 ? " " : m));
}

const squashSpace = (s: string): string => s.replace(/\s+/g, " ").trim();
const stripTags = (html: string): string => decodeEntities(html.replace(/<[^>]*>/g, " "));

/** Pure: HTML to cleaned text plus the http(s) links on it (mailto: and tel: are dropped). */
export function htmlToPage(url: string, html: string): Page {
  const body = html.replace(/<(script|style|noscript|template|svg)\b[\s\S]*?<\/\1>/gi, " ").replace(/<!--[\s\S]*?-->/g, " ");
  const links: PageLink[] = [];
  for (const m of body.matchAll(/<a\s[^>]*?href\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)) {
    try {
      const abs = new URL(decodeEntities(m[1]!.trim()), url);
      if (abs.protocol === "http:" || abs.protocol === "https:") links.push({ href: abs.href, text: squashSpace(redactContacts(stripTags(m[2]!))).slice(0, 120) });
    } catch { /* allow-failopen: a malformed href is not a link */ }
  }
  return { url, text: squashSpace(redactContacts(stripTags(body))).slice(0, MAX_PAGE_BYTES), links: links.slice(0, 400) };
}

async function publicHost(u: URL, deps: FetchDeps): Promise<boolean> {
  const host = u.hostname.replace(/^\[|\]$/g, "");
  if (isIP(host) !== 0) return isPublicIp(host);
  const addresses = await deps.resolve(host);
  return addresses.length > 0 && addresses.every(isPublicIp);
}

/** One page, or null for anything that is not a plain public HTML page. Never throws. */
export async function fetchPage(rawUrl: string, deps: FetchDeps = realFetchDeps): Promise<Page | null> {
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
      if (res.status !== 200 || !/^(text\/html|application\/xhtml)/i.test(res.headers.get("content-type") ?? "")) return null;
      return htmlToPage(u.href, (await res.text()).slice(0, MAX_PAGE_BYTES * 2));
    }
    return null;
  } catch {
    return null; // allow-failopen: any fetch failure reads as "not found" for that page
  }
}
