/**
 * FounderOS — the employer's own posting date for an aggregator row (T-154)
 * =========================================================================
 * An aggregator re-lists an old vacancy and stamps it with today's date. Once the row's link is the employer's
 * form, the employer's board says when the role was really published; that date replaces the aggregator's, and a
 * role past the freshness window is dropped instead of being shown as new. A board that cannot be read, or a
 * posting that is not on it, keeps the row and the date it came with: absence is not proof of age.
 */

import { mapWithConcurrencyLimit } from "../../core/concurrency.js";
import { recordRowUrl } from "../../db/job-apply-lane-queries.js";
import { childLogger } from "../../infra/logger.js";
import { boardOfUrl, matchTitle, type BoardFetchLike } from "./aggregator-board-match.js";
import { resolveEmployerApplyUrl } from "./aggregator-apply-url.js";
import { fetchBoard, type FreeCandidate } from "./free-ats-source.js";
import { isStale } from "./free-ingest-filters.js";
import type { JobSearchProfile } from "./profile-config.js";

const log = childLogger({ module: "jobhunt:employer-date" });
const RESOLVE_CONCURRENCY = 2;
const MEMO_MAX = 2000;

export interface EmployerDateDeps {
  readonly resolve: (url: string) => Promise<string>;
  readonly fetchBoard: BoardFetchLike;
  /** Listings already dated, by aggregator URL: a dropped repost is never stored, so every sweep meets it again. */
  readonly memo: Map<string, { readonly url: string; readonly postedAt: Date }>;
}

const realDeps: EmployerDateDeps = { resolve: (url) => resolveEmployerApplyUrl(url), fetchBoard: (b) => fetchBoard(b), memo: new Map() };

/** One posting, whatever the link adds to it: the query string, a trailing slash, the form's own path. */
export function postingKey(url: string): string {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname.replace(/\/+$/, "").replace(/\/(?:c\/new|apply|application)$/i, "")}`.toLowerCase();
  } catch {
    return url;
  }
}

/** When the employer published the posting at `url`, or null when its board does not say. Never throws. */
export async function employerPostedAt(url: string, row: { readonly company: string; readonly title?: string }, read: BoardFetchLike = realDeps.fetchBoard): Promise<Date | null> {
  const board = boardOfUrl(url, row.company);
  // A Workday tenant is many pages and rate-limited (#1387): one date is not worth a whole read.
  if (!board || board.ats === "workday") return null;
  try {
    const res = await read(board);
    const jobs = res.ok ? (res.candidates ?? []) : [];
    const key = postingKey(url);
    const hit = jobs.find((j) => postingKey(j.url) === key) ?? (row.title ? matchTitle(row.title, jobs) : null);
    return hit?.postedAt ?? null;
  } catch (err) {
    // allow-failopen: the row keeps the date it came with, as before T-154.
    log.warn({ board: board.token, err: (err as Error).message }, "Employer posting date not read");
    return null;
  }
}

/** Aggregator rows get the employer's form URL and posting date; those now past the window are dropped and counted. */
export async function placeWithEmployer(
  candidates: readonly FreeCandidate[],
  now: Date,
  maxAgeHours: number | undefined,
  profile: JobSearchProfile,
  deps: EmployerDateDeps = realDeps,
): Promise<{ readonly kept: FreeCandidate[]; readonly stale: number }> {
  // One read per board and pass: a recruiter's board often carries thirty of the listings.
  const reads = new Map<string, ReturnType<BoardFetchLike>>();
  const readOnce: BoardFetchLike = (board) => {
    const key = `${board.ats}:${board.token}`;
    const pending = reads.get(key) ?? deps.fetchBoard(board);
    reads.set(key, pending);
    return pending;
  };
  const placed = await mapWithConcurrencyLimit(candidates, RESOLVE_CONCURRENCY, async (c) => {
    const known = deps.memo.get(c.url);
    if (known) return { row: { ...c, ...known }, dated: true };
    const url = await deps.resolve(c.url);
    if (url === c.url) return { row: c, dated: false };
    const postedAt = await employerPostedAt(url, { company: c.board.name, title: c.title }, readOnce);
    if (!postedAt) return { row: { ...c, url }, dated: false };
    if (deps.memo.size >= MEMO_MAX) deps.memo.clear();
    deps.memo.set(c.url, { url, postedAt });
    return { row: { ...c, url, postedAt }, dated: true };
  });
  const kept = placed
    .filter(({ row, dated }) => !dated || row.postedAt === null || !isStale(row, (now.getTime() - row.postedAt.getTime()) / 3_600_000, maxAgeHours, profile))
    .map(({ row }) => row);
  return { kept, stale: placed.length - kept.length };
}

/** Store a row's resolved employer URL together with the employer's date, when the board gives one. */
export async function storeEmployerUrl(id: string, url: string, outcome?: string): Promise<void> {
  await recordRowUrl(id, url, outcome, (await employerPostedAt(url, { company: "" })) ?? undefined);
}
