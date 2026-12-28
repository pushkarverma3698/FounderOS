/**
 * FounderOS — run the corpus board import (T-147).
 *
 * `board-import.ts` is the pure join (sponsor names against published ATS company lists); this file does its I/O:
 * download the lists, poll every candidate once with the sweep's own `fetchBoard`, and keep the ones that hire in
 * the Netherlands. `scripts/jobhunt-import-sponsor-boards.ts` runs it into the curated CSV; the weekly
 * `board-import` cron runs it into the discovered registry, so no person has to remember it.
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import { mapWithConcurrencyLimit } from "../../core/concurrency.js";
import { childLogger } from "../../infra/logger.js";
import { joinEmployerBoards, joinSponsorBoards, parseAtsCorpus, parseEmployerList, type AtsCorpusRow, type CandidateBoard } from "./board-import.js";
import { countryFromLocation } from "./country.js";
import { fetchBoard, realSleep, PLATFORM_CONCURRENCY, PLATFORM_STAGGER_MS, type BoardFetch } from "./free-ats-source.js";
import { FREE_ATS_PLATFORMS, getFreeBoards, registerDiscoveredBoard, type BoardMarket, type FreeAts, type FreeBoard } from "./free-boards.js";
import { WIFE_FINANCE_PROFILE } from "./profiles/wife-nl-finance.js";
import { parseSponsorCsv, registerPathFrom, REPO_ROOT } from "./sponsor-registry.js";

const log = childLogger({ module: "board-import" });

export const NL_FINANCE_EMPLOYERS_PATH = resolve(REPO_ROOT, "docs/strategy/data/nl-finance-employers.csv");
const CORPUS_BASE = "https://raw.githubusercontent.com/kalil0321/ats-scrapers/main/ats-companies";
const FETCH_TIMEOUT_MS = 30_000;

/**
 * Row floors, ~70% of the counts seen on 2026-12-28. Below it the download is treated as broken: a truncated list
 * and a platform with no sponsors on it look identical.
 */
export const CORPUS_FLOORS: Readonly<Record<FreeAts, number>> = {
  greenhouse: 5200,
  lever: 1500,
  ashby: 3100,
  recruitee: 2300,
  smartrecruiters: 8300,
  workable: 4100,
  personio: 4300,
  workday: 3700,
  teamtailor: 3000,
  bamboohr: 10_300,
};

/** Workday answers this host 429 most of the time (T-149): polling candidates there would starve the sweep. */
export const AUTO_IMPORT_PLATFORMS: readonly FreeAts[] = FREE_ATS_PLATFORMS.filter((ats) => ats !== "workday");

export async function fetchCorpus(ats: FreeAts, fetchImpl: typeof fetch = fetch): Promise<AtsCorpusRow[]> {
  const url = `${CORPUS_BASE}/${ats}.csv`;
  const response = await fetchImpl(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!response.ok) throw new Error(`Could not fetch the ${ats} company list from ${url}: HTTP ${response.status}`);
  const rows = parseAtsCorpus(await response.text());
  const floor = CORPUS_FLOORS[ats];
  if (rows.length < floor) {
    throw new Error(`The ${ats} company list has only ${rows.length} rows, expected at least ${floor}: refusing a truncated list.`);
  }
  return rows;
}

export interface VerifiedBoard {
  readonly board: CandidateBoard;
  readonly live: boolean;
  readonly error: string | null;
  readonly postings: number;
  /** Postings located in the Netherlands, read with the free lane's own city list. */
  readonly nlPostings: number;
}

export type FetchOne = (board: FreeBoard) => Promise<BoardFetch>;

async function pollOnce(board: CandidateBoard, market: BoardMarket, fetchOne: FetchOne): Promise<VerifiedBoard> {
  const result = await fetchOne({ name: board.name, ats: board.ats, token: board.token, markets: [market] });
  if (!result.ok) return { board, live: false, error: result.error, postings: 0, nlPostings: 0 };
  const nlPostings = result.candidates.filter((c) => countryFromLocation(c.location, WIFE_FINANCE_PROFILE) === "NL").length;
  return { board, live: true, error: null, postings: result.candidates.length, nlPostings };
}

/**
 * Poll every candidate with the same request, and at the same per-platform pace, the sweep will use for it.
 * `fetchBoard` already waits out a Retry-After, so a board still throttled after that is left for next week's run.
 */
export async function verifyLive(
  candidates: readonly CandidateBoard[],
  market: BoardMarket = "NL",
  fetchOne: FetchOne = (board) => fetchBoard(board, { ...realSleep, cache: null }),
): Promise<VerifiedBoard[]> {
  const byPlatform = await Promise.all(
    FREE_ATS_PLATFORMS.map((ats) =>
      mapWithConcurrencyLimit(
        candidates.filter((c) => c.ats === ats),
        PLATFORM_CONCURRENCY[ats],
        (c) => pollOnce(c, market, fetchOne),
        PLATFORM_STAGGER_MS[ats],
      ),
    ),
  );
  return byPlatform.flat();
}

/**
 * A name match is not a country: "Sony" is also Sony Japan. A board earns a poll every 30 minutes only when it lists
 * a Dutch vacancy now. The import re-runs weekly, so an employer between vacancies is picked up when it hires again.
 */
export function hiresInNetherlands(v: VerifiedBoard): boolean {
  return v.live && v.nlPostings > 0;
}

/** Sponsor and finance-brand joins as one list, each board once. */
export function joinAll(
  sponsors: readonly string[],
  employersCsv: string,
  corpora: ReadonlyMap<FreeAts, readonly AtsCorpusRow[]>,
  existing: readonly FreeBoard[],
): CandidateBoard[] {
  const fromSponsors = joinSponsorBoards(sponsors, corpora, existing);
  const seen = new Set(fromSponsors.map((c) => `${c.ats}:${c.token.toLowerCase()}`));
  const fromBrands = joinEmployerBoards(parseEmployerList(employersCsv), corpora, existing);
  return [...fromSponsors, ...fromBrands.filter((c) => !seen.has(`${c.ats}:${c.token.toLowerCase()}`))];
}

export interface BoardImportDeps {
  readonly corpus: (ats: FreeAts) => Promise<readonly AtsCorpusRow[]>;
  readonly sponsors: () => readonly string[];
  readonly employersCsv: () => string;
  readonly existing: () => readonly FreeBoard[];
  readonly verify: (candidates: readonly CandidateBoard[]) => Promise<readonly VerifiedBoard[]>;
  readonly register: typeof registerDiscoveredBoard;
  readonly send: (text: string) => Promise<unknown>;
}

export function boardImportDeps(send: BoardImportDeps["send"]): BoardImportDeps {
  return {
    corpus: (ats) => fetchCorpus(ats),
    sponsors: () => parseSponsorCsv(readFileSync(registerPathFrom(), "utf8")),
    employersCsv: () => readFileSync(NL_FINANCE_EMPLOYERS_PATH, "utf8"),
    existing: getFreeBoards,
    verify: (candidates) => verifyLive(candidates),
    register: registerDiscoveredBoard,
    send,
  };
}

export interface BoardImportOutcome {
  readonly candidates: number;
  readonly added: number;
  readonly dead: number;
  readonly brokenLists: readonly string[];
}

/** The founder's line, or null when nothing changed and nothing broke. */
export function boardImportMessage(o: BoardImportOutcome, nlJobs: number): string | null {
  const broken = o.brokenLists.length > 0 ? `Company lists that failed to download: ${o.brokenLists.join(", ")}. They are retried next week.` : "";
  const added = o.added > 0 ? `Job supply: ${o.added} new ${o.added === 1 ? "employer" : "employers"} with ${nlJobs} open ${nlJobs === 1 ? "job" : "jobs"} in the Netherlands added to the sweep.` : "";
  const text = [added, broken].filter(Boolean).join("\n");
  return text || null;
}

/** Weekly: add every sponsor or finance employer that now lists Dutch vacancies on a board we can read. */
export async function runBoardImport(deps: BoardImportDeps): Promise<BoardImportOutcome> {
  const corpora = new Map<FreeAts, readonly AtsCorpusRow[]>();
  const brokenLists: string[] = [];
  for (const ats of AUTO_IMPORT_PLATFORMS) {
    try {
      corpora.set(ats, await deps.corpus(ats));
    } catch (err) {
      // allow-failopen: one broken list must not cost the other platforms; it is named in the message.
      brokenLists.push(ats);
      log.warn({ ats, err: (err as Error).message }, "Company list unavailable");
    }
  }
  const sponsors = deps.sponsors();
  if (sponsors.length === 0) throw new Error("The IND sponsor register parsed to zero names: refusing an import that would look like an empty market.");
  const candidates = joinAll(sponsors, deps.employersCsv(), corpora, deps.existing());
  const verified = await deps.verify(candidates);
  const keep = verified.filter(hiresInNetherlands);
  for (const { board } of keep) await deps.register({ name: board.name, ats: board.ats, token: board.token, markets: ["NL"] });

  const outcome = { candidates: candidates.length, added: keep.length, dead: verified.filter((v) => !v.live).length, brokenLists };
  log.info(outcome, "Board import complete");
  const text = boardImportMessage(outcome, keep.reduce((n, v) => n + v.nlPostings, 0));
  if (text) await deps.send(text);
  return outcome;
}
