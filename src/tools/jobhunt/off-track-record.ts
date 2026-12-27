/**
 * Writes one track-filter check per sweep and profile (T-63). The scoreboard reads the newest one.
 * Counts and a few example titles only; the full title list is never stored.
 */

import { TENANT } from "../../core/config.js";
import { writeAuditEntry } from "../../db/queries.js";
import { childLogger } from "../../infra/logger.js";
import type { JobSearchProfile } from "./profile-config.js";
import { OFF_TRACK_SAMPLE_ACTION, summariseOffTrack } from "./off-track-sample.js";

const log = childLogger({ module: "jobhunt:off-track-record" });

export async function recordOffTrackCheck(sweepId: string, profile: JobSearchProfile, titles: readonly string[]): Promise<void> {
  if (profile.skillsDictionaryName !== "tech" || titles.length === 0) return;
  try {
    const summary = summariseOffTrack(titles, profile);
    await writeAuditEntry({
      action: OFF_TRACK_SAMPLE_ACTION,
      idempotency_key: `off-track-sample:${sweepId}:${profile.id}`,
      payload: { profileId: profile.id, ...summary },
      tenant_id: TENANT,
    });
  } catch (err) {
    // allow-failopen: a diagnostic line must never fail a sweep that screens real roles.
    log.warn({ err: (err as Error).message }, "Off-track check not recorded");
  }
}
