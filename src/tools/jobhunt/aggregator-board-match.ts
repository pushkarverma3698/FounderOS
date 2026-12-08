/**
 * FounderOS — resolve an aggregator row from the employer name (T-58).
 *
 * Himalayas and Arbeitnow answer 403 to the VPS IP, and Jobicy never carries an employer link, so
 * the redirect in aggregator-apply-url.ts fails for most rows. The fallback never touches the
 * aggregator: it looks the employer up in the free-board registry (the known Greenhouse, Lever,
 * Ashby, ... boards), reads that board's public jobs and takes the posting whose title matches.
 * Only an exact normalised company match and a unique title match count; it never guesses a URL.
 */

import type { FreeBoard } from "./free-boards.js";
import { extractBoardToken } from "./board-token.js";
import type { FreeCandidate } from "./free-ats-source.js";

// Legal forms of one entity only. "group", "holding", "co" and "company" name different companies ("Mercury Group" is not "Mercury Inc"), so they stay (T-70).
const LEGAL_SUFFIX = /\b(?:inc|llc|ltd|limited|gmbh|bv|b v|nv|n v|ag|sa|plc|corp|corporation)\b/g;
const MAX_BOARDS = 3;

export type BoardFetchLike = (board: FreeBoard) => Promise<{ readonly ok: boolean; readonly candidates?: readonly FreeCandidate[]; readonly employer?: string }>;

const squash = (s: string): string =>
  s.toLowerCase().normalize("NFKD").replace(/[\u0300-\u036f]/g, "").replace(/&/g, " and ").replace(/[^a-z0-9]+/g, " ").trim();

export function normCompany(name: string): string {
  return squash(name).replace(LEGAL_SUFFIX, " ").replace(/\s+/g, " ").trim();
}

export function normTitle(title: string): string {
  return squash(title.replace(/\((?:m|f|d|w|x|\/|\s)+\)/gi, " ")).replace(/\s+/g, " ").trim();
}

/** Boards whose registered name is the employer, nothing looser. */
export function boardsForCompany(company: string, boards: readonly FreeBoard[]): FreeBoard[] {
  const want = normCompany(company);
  if (!want) return [];
  return boards.filter((b) => normCompany(b.name) === want);
}

/** The one posting with this exact normalised title; null when none or when two differ in URL. */
export function matchTitle(title: string, jobs: readonly FreeCandidate[]): FreeCandidate | null {
  const want = normTitle(title);
  if (!want) return null;
  const hits = jobs.filter((j) => normTitle(j.title) === want);
  const urls = new Set(hits.map((j) => j.url));
  return hits.length > 0 && urls.size === 1 ? (hits[0] ?? null) : null;
}

export type BoardMatch = { readonly url: string; readonly board: FreeBoard } | { readonly url: null; readonly boards: number };

/** Look the employer up on the registry boards and match the posting title. */
export async function resolveFromBoards(
  company: string,
  title: string,
  boards: readonly FreeBoard[],
  fetchBoardImpl: BoardFetchLike,
): Promise<BoardMatch> {
  const mine = boardsForCompany(company, boards).slice(0, MAX_BOARDS);
  for (const board of mine) {
    let fetched: Awaited<ReturnType<BoardFetchLike>>;
    try {
      fetched = await fetchBoardImpl(board);
    } catch {
      // allow-failopen: an unreadable board is the same as no match; the row is recorded, not sent.
      continue;
    }
    const hit = fetched.ok ? matchTitle(title, fetched.candidates ?? []) : null;
    if (hit) return { url: hit.url, board };
  }
  return { url: null, boards: mine.length };
}

/** The `ats/token` of a resolved employer URL when it is a known-platform board; null otherwise. */
export function boardOfUrl(url: string, company: string): { readonly name: string; readonly ats: FreeBoard["ats"]; readonly token: string; readonly markets: readonly never[] } | null {
  const t = extractBoardToken(url);
  return t ? { name: company, ats: t.ats, token: t.token, markets: [] } : null;
}
