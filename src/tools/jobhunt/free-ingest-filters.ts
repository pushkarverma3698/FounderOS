/**
 * FounderOS — the free lane's cheap pre-screening filters
 * =======================================================
 * The three local facts a posting is judged on before it costs a body fetch:
 * is it recent, is it one of THIS candidate's tracks, is it in a market they can
 * work in. Split out of free-ingest.ts on 2026-09-04 to keep that file inside the
 * 400-line CI budget once the filters became per-profile.
 *
 * Pure by construction — `now` is passed in, never read — so the freshness
 * boundary is testable to the hour without waiting for one. Every filter RETURNS
 * ITS COUNT: a silent drop makes a filtered-out row and an empty market look
 * identical, and that ambiguity has already cost this pipeline weeks.
 */

import { getProfile, type JobSearchProfile } from "./profile-config.js";
import { countryFromLocation } from "./country.js";
import { classifyTrack } from "./tracks.js";
import { getAdapter } from "./adapters/index.js";
import { intEnv } from "../../core/config.js";
import type { FreeCandidate } from "./free-ats-source.js";

/**
 * How far back a posting may have been published and still be a candidate.
 * Default: 720h (30 days) to drain standing inventory once. Deduplication is
 * handled by keepUnseen (tracker lookup), while age bounds relevance.
 *
 * Deliberately much wider than the 30-minute polling interval. The window is the
 * lane's tolerance for its own downtime: a deploy, a restart or a host outage
 * costs nothing, because the next sweep still sees everything published while the
 * lane was dark. Narrowing it to match the interval would make every missed sweep
 * a permanent hole, and a permanent hole in a feed nobody is invoicing is
 * invisible. The overlap it creates is free: a posting seen in an earlier sweep
 * is already in the tracker and is dropped before it costs a body fetch.
 *
 * Parsed with intEnv, NOT `Number(process.env[...] ?? 720)`. `??` only catches
 * unset; a present-but-blank `FREE_LANE_MAX_AGE_HOURS=` in a .env parses to 0,
 * every posting becomes stale, and the lane silently returns to screening zero —
 * the exact defect this window was widened to fix. intEnv rejects 0, NaN and
 * negatives and falls back, so the failure direction is "too wide", never "dark".
 */
export const FREE_LANE_MAX_AGE_HOURS = intEnv("FREE_LANE_MAX_AGE_HOURS", 720);

/**
 * The same window for a posting whose location says the Netherlands: 90 days (T-150).
 * Dutch employers leave roles open longer than 30 days: on 2026-12-28, 1,140 Dutch boards
 * still listed 69 on-track roles aged 30-90 days that the tracker had never held. Past 90
 * days the postings are mostly evergreen, so those still drop.
 */
export const FREE_LANE_NL_MAX_AGE_HOURS = intEnv("FREE_LANE_NL_MAX_AGE_HOURS", 2160);

/** Is this posting too old? An explicit window applies to every country alike. */
export function isStale(
  candidate: FreeCandidate,
  ageHours: number,
  explicitMaxAgeHours: number | undefined,
  profile: JobSearchProfile,
): boolean {
  if (explicitMaxAgeHours !== undefined) return ageHours > explicitMaxAgeHours;
  if (ageHours <= FREE_LANE_MAX_AGE_HOURS) return false;
  // Age first: the country lookup runs only for rows between the two windows.
  return ageHours > FREE_LANE_NL_MAX_AGE_HOURS || countryFromLocation(candidate.location, profile) !== "NL";
}

/** The window as the run's notes print it. */
export function describeAgeWindow(explicitMaxAgeHours?: number): string {
  return explicitMaxAgeHours !== undefined
    ? `${explicitMaxAgeHours}h`
    : `${FREE_LANE_MAX_AGE_HOURS}h (Dutch ones ${FREE_LANE_NL_MAX_AGE_HOURS}h)`;
}

/** "netherlands" → "the Netherlands" reads as a place; the raw key does not. */
function titleCase(value: string): string {
  return value.replace(/\b[a-z]/g, (c) => c.toUpperCase());
}

function hoursSince(date: Date, now: Date): number {
  return (now.getTime() - date.getTime()) / 3_600_000;
}

export interface StaleBands {
  /** Stale only because the window is under 30 days (a non-default maxAgeHours). */
  readonly under30: number;
  readonly d30to60: number;
  readonly d60to90: number;
  readonly d90plus: number;
}

function emptyBands(): { under30: number; d30to60: number; d60to90: number; d90plus: number } {
  return { under30: 0, d30to60: 0, d60to90: 0, d90plus: 0 };
}

/** Counts one stale row into `bands` when it is on-track and in a target market. */
function bandStaleRow(
  bands: ReturnType<typeof emptyBands>,
  candidate: FreeCandidate,
  ageHours: number,
  profile: JobSearchProfile,
): void {
  if (classifyTrack(candidate.title, profile) === null) return;
  const country = countryFromLocation(candidate.location, profile);
  if (country === "other" || country === "unknown") return;
  const days = ageHours / 24;
  if (days >= 90) bands.d90plus += 1;
  else if (days >= 60) bands.d60to90 += 1;
  else if (days >= 30) bands.d30to60 += 1;
  else bands.under30 += 1;
}

export interface FilterOutcome {
  readonly kept: readonly FreeCandidate[];
  readonly notes: readonly string[];
  readonly counts: {
    readonly undated: number;
    readonly stale: number;
    readonly offTrack: number;
    readonly offMarket: number;
    /**
     * T-148: of the `stale` rows, those on-track by title and in one of the
     * profile's target markets (country known), by absolute age in days. Measures what the age cut costs; never gates.
     */
    readonly staleOnTrackInMarket: StaleBands;
  };
  /** Titles dropped as off-track, for the T-63 sample. Never printed whole. */
  readonly offTrackTitles: readonly string[];
}

/**
 * The three cheap filters, applied in order and each one counted.
 *
 * Pure: a `now` is passed in rather than read, so the freshness boundary is
 * testable to the hour without waiting for one.
 *
 * An undated posting is DROPPED, not kept. Every one of these platforms states a
 * publication date, so a missing one means a malformed row — and treating unknown
 * age as fresh is exactly how a three-year-old listing reaches the top of a brief
 * that promised the founder new roles.
 */
export function filterCandidates(
  candidates: readonly FreeCandidate[],
  now: Date,
  maxAgeHours?: number,
  profile: JobSearchProfile = getProfile(),
): FilterOutcome {
  let undated = 0;
  let stale = 0;
  let offTrack = 0;
  let offMarket = 0;
  const bands = emptyBands();
  const offTrackTitles: string[] = [];

  const kept = candidates.filter((candidate) => {
    // A `dateOnlyInDetail` platform (BambooHR) states no date on the list
    // payload by construction — see adapters/bamboohr.ts. Judging freshness here
    // would drop every one of its postings as `undated` before hydration ever
    // runs, which is exactly what makes those boards worth nothing. Its date
    // check is deferred to `applyDeferredFreshness`, once the detail fetch has
    // actually supplied one; track and market are still judged here, same as
    // every other platform.
    const deferDate = getAdapter(candidate.board.ats)?.dateOnlyInDetail === true;

    if (!deferDate) {
      const postedAt = candidate.postedAt;
      if (postedAt === null) {
        undated += 1;
        return false;
      }
      const ageHours = hoursSince(postedAt, now);
      if (isStale(candidate, ageHours, maxAgeHours, profile)) {
        stale += 1;
        bandStaleRow(bands, candidate, ageHours, profile);
        return false;
      }
    }
    if (classifyTrack(candidate.title, profile) === null) {
      offTrack += 1;
      offTrackTitles.push(candidate.title);
      return false;
    }
    // `unknown` stays: a remote posting frequently states no country, and
    // discarding those would drop the most reachable roles on the board.
    if (countryFromLocation(candidate.location, profile) === "other") {
      offMarket += 1;
      return false;
    }
    return true;
  });

  const notes: string[] = [];
  // NOT "seen in an earlier sweep". That was the wording until 2026-08-21 and it
  // is a claim this function cannot make: it runs AHEAD of `keepUnseen` and has
  // no database knowledge at all. Production settled it — 554 rows in
  // `job_applications` lifetime against 24,446 dropped here every thirty
  // minutes, so at most 554 of them had ever been seen and the rest were open
  // roles nobody had ever looked at. A note that explains a drop away is worse
  // than no note, because it stops anyone asking what is behind the number.
  if (stale > 0) notes.push(`${stale} postings older than ${describeAgeWindow(maxAgeHours)} — not screened`);
  // Named from the profile rather than branched on its id. A `profile.id ===
  // "pushkar-nl-tech"` special case reintroduces exactly the per-candidate
  // hardcoding this whole module was pulled apart to remove, and it makes the
  // second candidate's note the vaguer of the two for no reason.
  if (offTrack > 0) {
    const trackList = profile.trackPriority.join(", ");
    notes.push(`${offTrack} postings matched none of ${profile.candidateName}'s tracks (${trackList})`);
  }
  if (offMarket > 0) {
    const marketList = profile.targetCountries.map((c) => titleCase(c.names[0] ?? c.code)).join(" or ");
    notes.push(`${offMarket} postings were outside ${marketList}`);
  }
  if (undated > 0) notes.push(`${undated} postings stated no publication date and were skipped`);

  return { kept, notes, counts: { undated, stale, offTrack, offMarket, staleOnTrackInMarket: bands }, offTrackTitles };
}

/**
 * The freshness check `filterCandidates` deferred for `dateOnlyInDetail`
 * platforms, run now that hydration has (maybe) supplied a real date.
 *
 * Counted into the SAME undated/stale reasons `filterCandidates` uses rather
 * than a new pair of buckets — a second, differently-named bucket for "dropped
 * for the same reason, just later" would be exactly the ambiguity this pipeline
 * has already lost weeks to, wearing a new label.
 */
export function applyDeferredFreshness(
  hydrated: readonly FreeCandidate[],
  now: Date,
  maxAgeHours?: number,
  profile: JobSearchProfile = getProfile(),
): { kept: FreeCandidate[]; undated: number; stale: number; staleOnTrackInMarket: StaleBands } {
  let undated = 0;
  let stale = 0;
  const bands = emptyBands();

  const kept = hydrated.filter((candidate) => {
    if (getAdapter(candidate.board.ats)?.dateOnlyInDetail !== true) return true;

    if (candidate.postedAt === null) {
      undated += 1;
      return false;
    }
    const ageHours = hoursSince(candidate.postedAt, now);
    if (isStale(candidate, ageHours, maxAgeHours, profile)) {
      stale += 1;
      bandStaleRow(bands, candidate, ageHours, profile);
      return false;
    }
    return true;
  });

  return { kept, undated, stale, staleOnTrackInMarket: bands };
}

/**
 * The candidate's location string with whatever the DETAIL payload knows folded
 * in — city, country, or both.
 *
 * Pure string work on purpose: `countryFromLocation` already knows how to read a
 * place out of a location string for every platform, and teaching a second thing
 * to map country names to codes is how the two answers drift. This just makes the
 * string say what the employer actually said.
 *
 * Nothing is appended twice: a location that already names the country keeps its
 * own wording ("Amsterdam, Netherlands" does not become
 * "Amsterdam, Netherlands, Netherlands"), and a detail payload with nothing to
 * add returns the original untouched — including an empty one, because an absent
 * location must stay `unknown` rather than become a guess.
 */
export function mergeDetailLocation(
  current: string,
  detailLocation: string | null,
  detailCountry: string | null,
): string {
  const has = (needle: string | null, hay: string): boolean =>
    needle !== null && hay.toLowerCase().includes(needle.toLowerCase());

  let merged = current.trim();
  if (detailLocation !== null && !has(detailLocation, merged)) {
    merged = merged.length > 0 ? `${merged}, ${detailLocation}` : detailLocation;
  }
  if (detailCountry !== null && !has(detailCountry, merged)) {
    merged = merged.length > 0 ? `${merged}, ${detailCountry}` : detailCountry;
  }
  return merged;
}

/**
 * The market check `filterCandidates` could not make, run now that hydration has
 * supplied a location.
 *
 * Exactly the shape of `applyDeferredFreshness` above, for exactly the same class
 * of reason: some platforms answer the list endpoint without the field the gate
 * needs. MEASURED 2026-09-08 — Workday's list payload left `locationsText` empty
 * on the Michael Kors tenant, so a Paris shop-floor vacancy was `unknown` at the
 * first market gate, survived it (as `unknown` must, because a remote role names
 * no country), and reached rank 2 of a Netherlands-only brief. The detail payload
 * fetched moments later for its description said `France`.
 *
 * `unknown` still survives here. This gate only drops what hydration has
 * POSITIVELY placed in a market the candidate does not target — the same rule the
 * first market gate applies, at the first moment it can be applied.
 */
export function applyDeferredMarket(
  hydrated: readonly FreeCandidate[],
  profile: JobSearchProfile = getProfile(),
): { kept: FreeCandidate[]; offMarket: number } {
  let offMarket = 0;
  const kept = hydrated.filter((candidate) => {
    if (countryFromLocation(candidate.location, profile) !== "other") return true;
    offMarket += 1;
    return false;
  });
  return { kept, offMarket };
}

/**
 * Why a posting reached screening with no body — the distinction the funnel's
 * `bodyless` count throws away.
 *
 * Only one of these four is the employer's doing. The other three are ours, and
 * on 2026-09-06 one of them (`inlined-empty`, Lever serving its body as HTML
 * while the mapper read only `descriptionPlain`) closed the entire free lane for
 * thirty hours while the count said nothing but "7".
 */
export function bodylessCause(candidate: FreeCandidate): string {
  const adapter = getAdapter(candidate.board.ats);
  // A board on a platform we never wrote a mapper for. Ours to fix.
  if (!adapter) return "no-adapter";
  // The platform inlines bodies, so there is no detail URL to blame: either the
  // list mapper missed the field or the posting really is empty. Ours to check.
  if (adapter.getJobUrl(candidate.board, candidate.externalId) === null) return "inlined-empty";
  // The detail fetch ran and produced nothing — a timeout, a 404, or a genuinely
  // empty posting. `hydrateDescriptions` logs the fetch failures separately.
  return "detail-empty";
}

/**
 * One note that says which platform lost the postings and why.
 *
 * Returns null rather than an empty string when nothing was dropped: the caller
 * pushes the result into a notes list, and an empty note is a line of nothing in
 * the founder's brief.
 */
export function summariseBodyless(dropped: readonly FreeCandidate[]): string | null {
  if (dropped.length === 0) return null;

  const counts = new Map<string, number>();
  for (const candidate of dropped) {
    const key = `${candidate.board.ats} ${bodylessCause(candidate)}`;
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }

  const breakdown = [...counts]
    .sort((a, b) => b[1] - a[1])
    .map(([key, n]) => `${key} ×${n}`)
    .join(", ");

  return `${dropped.length} postings had no readable description and were skipped (${breakdown})`;
}
