/**
 * FounderOS — one aggregator row to its employer form, with the outcome (T-58).
 * Order: the aggregator's own apply redirect, then the employer-name lookup on the free boards
 * (the VPS IP is blocked by Himalayas and Arbeitnow, so the redirect usually fails).
 * A resolved employer board is registered so later postings come in directly.
 */

import { childLogger } from "../../infra/logger.js";
import { boardOfUrl, resolveFromBoards, type BoardFetchLike } from "./aggregator-board-match.js";
import { isAdzunaUrl, isJobicyUrl, resolveEmployerApplyDetailed } from "./aggregator-apply-url.js";
import { resolveByNameGuess } from "./aggregator-name-guess.js";
import { fetchBoard } from "./free-ats-source.js";
import { getFreeBoards, registerDiscoveredBoard, type FreeBoard } from "./free-boards.js";

const log = childLogger({ module: "aggregator-resolve" });

export interface AggregatorResolution {
  /** The employer's form URL, or null when none was found. */
  readonly url: string | null;
  /** Per-row outcome: "resolved to <host>", "blocked 403", "no employer link" or "no board match", with the fallback's result appended. */
  readonly outcome: string;
}

export interface ResolveDeps {
  readonly redirect: typeof resolveEmployerApplyDetailed;
  readonly boards: () => readonly FreeBoard[];
  readonly fetchBoard: BoardFetchLike;
  readonly register: typeof registerDiscoveredBoard;
}

const realDeps: ResolveDeps = { redirect: resolveEmployerApplyDetailed, boards: getFreeBoards, fetchBoard, register: registerDiscoveredBoard };

const hostOf = (url: string): string => {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
};

async function registerBoard(deps: ResolveDeps, url: string, company: string): Promise<void> {
  const board = boardOfUrl(url, company);
  if (board) await registerFound(deps, board);
}

async function registerFound(deps: ResolveDeps, board: FreeBoard): Promise<void> {
  try {
    if (deps.boards().some((b) => b.ats === board.ats && b.token === board.token)) return;
    await deps.register(board);
  } catch (err) {
    // allow-failopen: a lost registry write only means later postings are not read directly; the row is already resolved.
    log.warn({ ats: board.ats, err: (err as Error).message }, "Resolved employer board could not be registered");
  }
}

export async function resolveAggregatorRow(
  row: { readonly company: string; readonly title: string; readonly url: string | null },
  deps: ResolveDeps = realDeps,
): Promise<AggregatorResolution> {
  const url = row.url ?? "";
  const first = isJobicyUrl(url) || isAdzunaUrl(url) ? ({ url, outcome: "no redirect" } as const) : await deps.redirect(url);
  if (first.outcome === "redirect") {
    await registerBoard(deps, first.url, row.company);
    return { url: first.url, outcome: `resolved to ${hostOf(first.url)}` };
  }
  const page = first.outcome === "blocked" ? `blocked ${first.status}` : "no employer link";
  const match = await resolveFromBoards(row.company, row.title, deps.boards(), deps.fetchBoard);
  if (match.url !== null) return { url: match.url, outcome: `resolved to ${hostOf(match.url)} (by employer name; page ${page})` };
  const guess = await resolveByNameGuess(row.company, row.title, row.url, deps.fetchBoard);
  if (guess.url !== null) {
    await registerFound(deps, guess.board);
    return { url: guess.url, outcome: `resolved to ${hostOf(guess.url)} (by name guess; page ${page})` };
  }
  return { url: null, outcome: `${page}; no board match${match.boards ? ` (${match.boards} board(s) read)` : ""}` };
}
