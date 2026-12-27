/**
 * Per-platform drop counts (T-93). The free-ats ledger row held one stale / off_track / off_market /
 * undated total for every board, so "BambooHR yields 0.04 rows per board, Greenhouse 1.3" could not be
 * traced to a filter. This runs the same pure filter per platform, on the pre-aggregator board candidates,
 * for one profile (the default). A `dateOnlyInDetail` platform (BambooHR) shows 0 stale/undated here: its
 * date is judged after hydration. Read it with:
 *   SELECT feed, sum(screened) postings, sum(stale), sum(off_track), sum(off_market), sum(undated)
 *   FROM agents.job_ingest_runs WHERE feed LIKE 'free-ats-platform:%' AND created_at > now()-interval '1 day' GROUP BY 1;
 */
import { filterCandidates } from "./free-ingest-filters.js";
import type { FreeCandidate } from "./free-ats-source.js";
import type { JobSearchProfile } from "./profile-config.js";

export interface PlatformDrops {
  readonly seen: number;
  readonly undated: number;
  readonly stale: number;
  readonly offTrack: number;
  readonly offMarket: number;
}

export function dropCountsByPlatform(
  candidates: readonly FreeCandidate[],
  now: Date,
  maxAgeHours?: number,
  profile?: JobSearchProfile,
): Map<string, PlatformDrops> {
  const by = new Map<string, FreeCandidate[]>();
  for (const c of candidates) {
    const g = by.get(c.board.ats);
    if (g) g.push(c);
    else by.set(c.board.ats, [c]);
  }
  const out = new Map<string, PlatformDrops>();
  for (const [ats, group] of by) {
    const { counts } = filterCandidates(group, now, maxAgeHours, profile);
    out.set(ats, { seen: group.length, ...counts });
  }
  return out;
}
