/**
 * Off-track sample (pure)
 * =======================
 * T-63. Each free sweep drops ~23k postings as `off_track` and nobody had read any of them, so supply
 * could be lost at the title filter rather than at the boards. This module draws a random sample of the
 * dropped titles and flags the ones that LOOK like a software seat the classifier missed.
 *
 * `looksOnTrack` is a canary, not a rule: it is looser than `classifyTrack` on purpose and its hits are
 * read by a person. A hit becomes a title rule only with a must-stay-off-track test beside it. First
 * measurement (2026-12-06, 120 random boards, 165 fresh off-track titles): one hit ("Staff Mobile
 * Engineer"), no rule change. Tech profiles only: the finance profile has no software role to miss.
 */

import type { JobSearchProfile } from "./profile-config.js";

export const OFF_TRACK_SAMPLE_SIZE = 200;
export const OFF_TRACK_EXAMPLES_MAX = 8;
export const OFF_TRACK_SAMPLE_ACTION = "job_off_track_sample";

const SEAT = /(?<![a-z0-9])(?:engineer|developer|programmer|swe|sde|ontwikkelaar|programmeur)(?![a-z0-9])/i;

/** Seats named "engineer" that are not software work: sales engineering, test, security, hardware, support. */
const NOT_SOFTWARE =
  /(?<![a-z0-9])(?:sales|solutions?|presales|pre-sales|demo|support|success|customer|field|security|grc|test|testing|qa|quality|electrical|electronics|hardware|mechanical|civil|manufacturing|process|project|network|facilities|sap|abap|salesforce|servicenow|atlassian|recruiter|intern|internship|apprentice|trainer)(?![a-z0-9])/i;

/** True when a dropped title reads like a software seat. Looser than classifyTrack, so a hit is a question, not a verdict. */
export function looksOnTrack(title: string, profile: Pick<JobSearchProfile, "skillsDictionaryName">): boolean {
  if (profile.skillsDictionaryName !== "tech") return false;
  return SEAT.test(title) && !NOT_SOFTWARE.test(title);
}

/** `n` titles drawn without replacement (partial Fisher-Yates). `random` is injected so the draw is testable. */
export function drawSample<T>(items: readonly T[], n: number, random: () => number = Math.random): T[] {
  const pool = [...items];
  const take = Math.min(n, pool.length);
  for (let i = 0; i < take; i += 1) {
    const j = i + Math.floor(random() * (pool.length - i));
    [pool[i], pool[j]] = [pool[j] as T, pool[i] as T];
  }
  return pool.slice(0, take);
}

export interface OffTrackSummary {
  /** Every off-track title this sweep. */
  readonly offTrack: number;
  /** How many of them look on-track. */
  readonly looksOnTrack: number;
  /** Up to OFF_TRACK_EXAMPLES_MAX distinct titles, for a person to read. */
  readonly examples: readonly string[];
}

/** Counts over ALL dropped titles (cheap), not only a sample: the sample is for the script, the count is for the scoreboard. */
export function summariseOffTrack(titles: readonly string[], profile: Pick<JobSearchProfile, "skillsDictionaryName">): OffTrackSummary {
  const hits = titles.filter((t) => looksOnTrack(t, profile));
  return { offTrack: titles.length, looksOnTrack: hits.length, examples: [...new Set(hits)].slice(0, OFF_TRACK_EXAMPLES_MAX) };
}

/** One plain scoreboard line from the newest summary of the last 7 days. Absent summary: no line, not a made-up 0. */
export function offTrackScoreboardLine(latest: OffTrackSummary | null): string | null {
  if (latest === null || latest.offTrack === 0) return null;
  const tail = latest.examples.length > 0 ? ` e.g. ${latest.examples.slice(0, 3).join("; ")}` : "";
  return `Track filter check (latest sweep this week): ${latest.looksOnTrack} of ${latest.offTrack} dropped titles look on-track.${tail}`;
}
