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
import type { FreeAts, FreeBoard } from "./free-boards.js";

export const PROBE_PLATFORMS: readonly FreeAts[] = ["recruitee", "personio", "teamtailor"];
export const PROBE_TIMEOUT_MS = 8_000;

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

/** True when the board states an employer and it normalises to the sponsor's name. */
export function employerMatchesSponsor(employer: string | null | undefined, sponsor: string): boolean {
  const a = employer ? normCompany(employer) : "";
  return a.length > 0 && a === normCompany(sponsor);
}

export async function probeSponsorBoard(
  sponsor: string,
  slug: string,
  ats: FreeAts,
  fetchImpl: typeof fetch = fetch,
): Promise<ProbeHit | null> {
  const adapter = getAdapter(ats);
  if (!adapter || slug.length < 2) return null;
  const board: FreeBoard = { name: sponsor, ats, token: slug, markets: [] };
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
  try {
    const res = await fetchImpl(adapter.getBoardUrl(board), { signal: controller.signal });
    if (!res.ok) {
      void res.body?.cancel();
      return null;
    }
    const payload: unknown = adapter.getWireFormat() === "xml" ? await res.text() : await res.json();
    const employer = adapter.employerName?.(payload) ?? null;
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
