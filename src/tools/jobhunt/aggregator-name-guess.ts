/**
 * FounderOS — last-resort aggregator resolve: guess the employer's board slug (T-58).
 *
 * Himalayas rows name employers that are not in the free-board registry. When no registry board
 * matches, build candidate boards from the company name (and the aggregator URL's /companies/<slug>/
 * segment) on the ATSes fetchBoard reads, fetch a bounded number and accept only a unique exact normalised title match on a board whose own
 * employer name normalises to the row's company (T-79). Workable and SmartRecruiters answer 200 with 0 postings for any slug,
 * so an empty or non-matching board is never a hit.
 */

import { matchTitle, normCompany, type BoardFetchLike } from "./aggregator-board-match.js";
import type { FreeAts, FreeBoard } from "./free-boards.js";

export const MAX_GUESSED_FETCHES = 18;
// Only ATSes whose own response names the employer: a 200 with a title match is not proof the board is theirs (T-79).
// Lever, Ashby and BambooHR carry no employer name, so a guessed slug on them is never accepted and never fetched.
const GUESS_ATS: readonly FreeAts[] = ["workable", "smartrecruiters", "greenhouse", "recruitee", "teamtailor", "personio"];

/** Slug guesses, most likely first: the aggregator's own company segment, then the name squashed with and without hyphens. */
export function slugGuesses(company: string, aggregatorUrl: string | null): string[] {
  const words = normCompany(company).split(" ").filter(Boolean);
  const out: string[] = [];
  let seg = "";
  try {
    // Matches both Himalayas (/companies/<slug>/...) and Arbeitnow (/jobs/companies/<slug>/...).
    seg = /^\/(?:jobs\/)?companies\/([a-z0-9-]+)\//i.exec(new URL(aggregatorUrl ?? "").pathname)?.[1]?.toLowerCase() ?? "";
  } catch {
    // allow-failopen: no usable aggregator URL only drops one slug guess.
  }
  for (const s of [seg, words.join(""), words.join("-")]) if (s && !out.includes(s)) out.push(s);
  return out;
}

export type GuessMatch = { readonly url: string; readonly board: FreeBoard } | { readonly url: null; readonly fetched: number };

export async function resolveByNameGuess(
  company: string,
  title: string,
  aggregatorUrl: string | null,
  fetchBoardImpl: BoardFetchLike,
): Promise<GuessMatch> {
  const want = normCompany(company);
  let fetched = 0;
  if (!want) return { url: null, fetched };
  for (const token of slugGuesses(company, aggregatorUrl)) {
    for (const ats of GUESS_ATS) {
      if (fetched >= MAX_GUESSED_FETCHES) return { url: null, fetched };
      const board: FreeBoard = { name: company, ats, token, markets: [] };
      fetched++;
      try {
        const res = await fetchBoardImpl(board);
        const own = res.ok && res.employer !== undefined && normCompany(res.employer) === want;
        const hit = own ? matchTitle(title, res.candidates ?? []) : null;
        if (hit) return { url: hit.url, board };
      } catch {
        // allow-failopen: an unreadable guessed board is no match; the row is recorded, not sent.
      }
    }
  }
  return { url: null, fetched };
}
