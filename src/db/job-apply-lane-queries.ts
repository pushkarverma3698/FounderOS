/**
 * job_applications: shadow apply lane reads and writes (kept out of job-queries.ts, over its line budget).
 */

import { and, asc, eq, gte, inArray, isNotNull, isNull, like, lt, ne, not, notLike, or, sql } from "drizzle-orm";
import { TENANT } from "../core/config.js";
import { getDb } from "./client.js";
import { writeAuditEntry } from "./queries.js";
import { applyQueueFreshnessSql } from "./job-queries.js";
import { HELD_RESOLVED_MARK, LIVE_POSTING_WINDOW_MS, POSTING_WINDOW_MS, RECHECKED_MARK, type BotCheckReopen } from "../tools/jobhunt/apply-lane.js";
import { MAC_ROW_WINDOW_MS } from "../tools/jobhunt/mac-worker-rules.js";
import { CV_FORMAT, CHAIN_DOWN_TAILOR_NOTE_PREFIX, CHAIN_DOWN_TAILOR_PREFIX } from "../tools/jobhunt/ats-record.js";
import { jobApplications, type JobApplication } from "./schema.js";

const WINDOW_MS = 24 * 60 * 60 * 1000;
/** How far back tailor-sweep retries rows that failed only because the LLM chain was down (T-128). */
const CHAIN_DOWN_RETRY_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const CANDIDATE_LIMIT = 200;

/** T-158: posted within 7 days, or within 30 when the row is verified live. Cutoffs are bound as ISO strings (never a raw Date). */
function laneFreshnessSql(now: Date) {
  const liveCutoff = new Date(now.getTime() - LIVE_POSTING_WINDOW_MS);
  const cutoff = new Date(now.getTime() - POSTING_WINDOW_MS);
  return or(
    applyQueueFreshnessSql(cutoff),
    and(eq(jobApplications.liveness, "live"), applyQueueFreshnessSql(liveCutoff)),
  );
}

/**
 * Coarse SQL cut of the shadow-apply pool: posted within 7 days (30 if live, T-51/T-158), no lane yet, best fit first then oldest. It drops rows with a flag or reject gate here, so rows
 * that can never be routed do not fill the limit and starve the ones that can. `isShadowCandidate` is the exact rule applied on top. */
export async function listLaneCandidates(profileId: string, now: Date, includeHeld = false, botChecks: BotCheckReopen | false = false): Promise<JobApplication[]> {
  const cutoff = new Date(now.getTime() - WINDOW_MS);
  // T-103: a pre-flag bot-check hand_off row is re-opened once; never one the Mac/Claude lane touched (result, attempt or live lease).
  const botCheckReopen = and(
    eq(jobApplications.apply_lane, "hand_off"),
    or(...(botChecks && botChecks.hcaptcha ? [like(jobApplications.apply_lane_reason, "%hCaptcha%")] : []), ...(botChecks && botChecks.recaptcha ? [like(jobApplications.apply_lane_reason, "%reCAPTCHA Enterprise%")] : [])),
    not(like(jobApplications.apply_lane_reason, `%${RECHECKED_MARK}%`)),
    isNull(jobApplications.mac_result),
    eq(jobApplications.mac_attempts, 0),
    or(isNull(jobApplications.mac_lease_until), lt(jobApplications.mac_lease_until, now)),
    lt(jobApplications.apply_lane_at, new Date(now.getTime() - MAC_ROW_WINDOW_MS)),
  );
  const reopen = [
    ...(includeHeld ? [and(eq(jobApplications.apply_lane, "auto"), like(jobApplications.apply_lane_reason, `%; ${HELD_RESOLVED_MARK}`))] : []),
    ...(botChecks && (botChecks.hcaptcha || botChecks.recaptcha) ? [botCheckReopen] : []),
  ];
  const anchor = sql`coalesce(${jobApplications.posted_at}, ${jobApplications.created_at})`;
  return getDb()
    .select()
    .from(jobApplications)
    .where(
      and(
        eq(jobApplications.profile_id, profileId),
        // Binds the cutoff as an ISO string: postgres.js throws on a raw Date in `sql` (T-66; same as 44c2fd7d).
        laneFreshnessSql(now),
        // T-87: with the resolved-send flag on, auto rows held for it are candidates again; nothing else that has a lane is.
        reopen.length > 0 ? or(isNull(jobApplications.apply_lane), ...reopen) : isNull(jobApplications.apply_lane),
        isNotNull(jobApplications.gate_json),
        not(like(jobApplications.gate_json, '%"status":"flag"%')),
        not(like(jobApplications.gate_json, '%"status":"reject"%')),
        isNull(jobApplications.applied_at),
        isNull(jobApplications.skipped_at),
        ne(jobApplications.liveness, "expired"),
        or(isNull(jobApplications.apply_lane_at), lt(jobApplications.apply_lane_at, cutoff)),
      ),
    )
    .orderBy(sql`${jobApplications.fit_score} desc nulls last`, asc(anchor))
    .limit(CANDIDATE_LIMIT);
}

/**
 * Claim a row before its form is opened: stamps `apply_lane_at` only while no stamp from the last 24h
 * exists, so two overlapping runs cannot open the same form. True when this caller won.
 */
export async function claimLaneRow(id: string, now: Date): Promise<boolean> {
  const cutoff = new Date(now.getTime() - WINDOW_MS);
  const claimed = await getDb()
    .update(jobApplications)
    // T-103: a re-opened bot-check hand_off row leaves the lane at claim (so the Mac lease query cannot match it while the
    // form is filled) and carries the once-only mark; the claim fails if the Mac lane touched the row since it was read.
    .set({
      apply_lane_at: now,
      apply_lane: sql`case when ${jobApplications.apply_lane} = 'hand_off' then null else ${jobApplications.apply_lane} end`,
      apply_lane_reason: sql`case when ${jobApplications.apply_lane} = 'hand_off' then coalesce(${jobApplications.apply_lane_reason}, '') || ${`; ${RECHECKED_MARK}`} else ${jobApplications.apply_lane_reason} end`,
    })
    .where(
      and(
        eq(jobApplications.id, id),
        or(isNull(jobApplications.apply_lane_at), lt(jobApplications.apply_lane_at, cutoff)),
        or(
          isNull(jobApplications.apply_lane),
          ne(jobApplications.apply_lane, "hand_off"),
          and(isNull(jobApplications.mac_result), eq(jobApplications.mac_attempts, 0), or(isNull(jobApplications.mac_lease_until), lt(jobApplications.mac_lease_until, now))),
        ),
      ),
    )
    .returning({ id: jobApplications.id });
  return claimed.length > 0;
}

/** Undo a claim on a row that never got a lane, so the next pass can pick it up again (T-19). */
export async function releaseLaneRow(id: string): Promise<void> {
  await getDb().update(jobApplications).set({ apply_lane_at: null }).where(and(eq(jobApplications.id, id), isNull(jobApplications.apply_lane)));
}

export async function recordLane(id: string, lane: string, reason: string, now: Date): Promise<void> {
  await getDb()
    .update(jobApplications)
    .set({ apply_lane: lane, apply_lane_reason: reason, apply_lane_at: now })
    .where(eq(jobApplications.id, id));
}

/** Audit action written once per aggregator row resolved to an employer URL (T-35). */
export const AGGREGATOR_RESOLVED_ACTION = "job_aggregator_resolved";

/** Replace an aggregator URL with the employer's own apply URL (T-17). */
export async function recordRowUrl(id: string, url: string, outcome?: string, postedAt?: Date): Promise<void> {
  await getDb().update(jobApplications).set({ url, ...(postedAt ? { posted_at: postedAt } : {}) }).where(eq(jobApplications.id, id));
  // One audit row per resolved row: the nightly scoreboard counts these (T-35). The stored URL no longer shows where the row came from.
  await writeAuditEntry({ action: AGGREGATOR_RESOLVED_ACTION, idempotency_key: `aggregator-resolved:${id}`, payload: { rowId: id, ...(outcome ? { outcome } : {}) }, tenant_id: TENANT });
}

/** Audit actions for shadow-pass outcomes the evening digest no longer prints (T-42). One SELECT on agents.action_log reads them per day. */
export const TAILOR_FAILED_ACTION = "job_tailor_failed";
export const AGGREGATOR_DROPPED_ACTION = "job_aggregator_dropped";

/** One audit row per row whose tailoring failed (the base CV stays); `reason` is short. */
export async function recordTailorFailure(id: string, profileId: string, reason: string): Promise<void> {
  await writeAuditEntry({ action: TAILOR_FAILED_ACTION, idempotency_key: `tailor-failed:${id}`, payload: { rowId: id, profileId, reason: reason.slice(0, 120) }, tenant_id: TENANT });
}

/** One audit row per aggregator row left out because no employer link was found. */
export async function recordAggregatorDropped(id: string, profileId: string, outcome?: string): Promise<void> {
  await writeAuditEntry({ action: AGGREGATOR_DROPPED_ACTION, idempotency_key: `aggregator-dropped:${id}`, payload: { rowId: id, profileId, ...(outcome ? { outcome } : {}) }, tenant_id: TENANT });
}

/** Store the ATS fit + tailoring result. Written once per row; its presence is the "already tried" marker. */
export async function recordAts(id: string, atsJson: string): Promise<void> {
  await getDb().update(jobApplications).set({ ats_json: atsJson }).where(eq(jobApplications.id, id));
}

export interface LaneReasonRow {
  readonly id: string;
  readonly company: string;
  readonly reason: string;
}

/** Open rows the shadow pass sent to needs_you since `since`, with the reason that names the unanswered questions. */
export async function listNeedsYouReasons(profileId: string, since: Date): Promise<LaneReasonRow[]> {
  const rows = await getDb()
    .select({ id: jobApplications.id, company: jobApplications.company, reason: jobApplications.apply_lane_reason })
    .from(jobApplications)
    .where(
      and(
        eq(jobApplications.profile_id, profileId),
        eq(jobApplications.apply_lane, "needs_you"),
        gte(jobApplications.apply_lane_at, since),
        isNull(jobApplications.applied_at),
        isNull(jobApplications.skipped_at),
        ne(jobApplications.liveness, "expired"),
      ),
    );
  return rows.flatMap((r) => (r.reason ? [{ id: r.id, company: r.company, reason: r.reason }] : []));
}

/** T-164: an open founder-lane row stays listed until applied, skipped or expired, if posted (or created) within 30 days. Best fit first, then newest laned. */
function openFounderRowSql(profileId: string, now: Date) {
  return and(
    eq(jobApplications.profile_id, profileId),
    inArray(jobApplications.apply_lane, ["needs_you", "hand_off"]),
    isNotNull(jobApplications.apply_lane_at),
    isNull(jobApplications.applied_at),
    isNull(jobApplications.skipped_at),
    ne(sql`coalesce(${jobApplications.liveness}, '')`, "expired"),
    applyQueueFreshnessSql(new Date(now.getTime() - LIVE_POSTING_WINDOW_MS)),
  );
}
const BEST_FIRST = [sql`${jobApplications.fit_score} desc nulls last`, sql`${jobApplications.apply_lane_at} desc`] as const;

/** Every open role routed to a person (needs_you, hand_off), however long ago: the evening batch's list and the scoreboard's Waiting line. Best fit first, then newest. */
export async function listWaitingLaneRows(profileId: string, now: Date): Promise<JobApplication[]> {
  return getDb().select().from(jobApplications).where(openFounderRowSql(profileId, now)).orderBy(...BEST_FIRST);
}

/**
 * The apply queue's list: every open founder-lane row (no 24h cut) plus `auto` rows laned in the last 24h (ready to send).
 * Best fit first, then newest.
 */
export async function listQueueLaneRows(profileId: string, now: Date): Promise<JobApplication[]> {
  const cutoff = new Date(now.getTime() - WINDOW_MS);
  return getDb()
    .select()
    .from(jobApplications)
    .where(
      or(
        openFounderRowSql(profileId, now),
        and(
          eq(jobApplications.profile_id, profileId),
          eq(jobApplications.apply_lane, "auto"),
          gte(jobApplications.apply_lane_at, cutoff),
          isNull(jobApplications.applied_at),
          isNull(jobApplications.skipped_at),
          ne(jobApplications.liveness, "expired"),
        ),
      ),
    )
    .orderBy(...BEST_FIRST);
}

/** Open rows routed in the last 24h only, including `auto`: the fresh-job send's own just-caught window (T-155). */
export async function listRecentQueueLaneRows(profileId: string, now: Date): Promise<JobApplication[]> {
  const cutoff = new Date(now.getTime() - WINDOW_MS);
  return getDb()
    .select()
    .from(jobApplications)
    .where(
      and(
        eq(jobApplications.profile_id, profileId),
        inArray(jobApplications.apply_lane, ["auto", "needs_you", "hand_off"]),
        gte(jobApplications.apply_lane_at, cutoff),
        isNull(jobApplications.applied_at),
        isNull(jobApplications.skipped_at),
        ne(jobApplications.liveness, "expired"),
      ),
    )
    .orderBy(asc(jobApplications.apply_lane_at));
}

/**
 * Laned rows still waiting on a person that were never tailored (T-53): lane hand_off or needs_you in the last
 * 24h, `ats_json` still null. Also re-picks open rows from the last 7 days across all lanes whose prior attempt
 * failed only because the LLM chain was down (`LLM invocation failed`, T-128), so an outage backlog drains once
 * the chain recovers instead of staying stuck on `tailor_status = 'failed'`. After those come rows of the same 7
 * days whose tailored CV was built by older code and not yet rebuilt (CV_FORMAT, T-161). Fresh untailored rows run first so
 * backlog retries never starve today's roles. Applied, skipped, and expired rows are intentionally excluded so we
 * never spend model calls on closed postings or fabricate `tailor_status = 'tailored'`.
 */
export async function listUntailoredLaneRows(profileId: string, now: Date, limit: number): Promise<JobApplication[]> {
  const cutoff = new Date(now.getTime() - WINDOW_MS);
  const retryCutoff = new Date(now.getTime() - CHAIN_DOWN_RETRY_WINDOW_MS);
  return getDb()
    .select()
    .from(jobApplications)
    .where(
      and(
        eq(jobApplications.profile_id, profileId),
        or(
          and(
            inArray(jobApplications.apply_lane, ["needs_you", "hand_off"]),
            gte(jobApplications.apply_lane_at, cutoff),
            isNull(jobApplications.ats_json),
          ),
          and(
            inArray(jobApplications.apply_lane, ["auto", "needs_you", "hand_off"]),
            gte(jobApplications.apply_lane_at, retryCutoff),
            or(isNull(jobApplications.tailor_status), eq(jobApplications.tailor_status, "failed")),
            or(
              like(jobApplications.ats_json, `%"tailor":"${CHAIN_DOWN_TAILOR_PREFIX}%`),
              and(isNull(jobApplications.ats_json), like(jobApplications.tailor_note, `${CHAIN_DOWN_TAILOR_NOTE_PREFIX}%`)),
            ),
          ),
          and(
            inArray(jobApplications.apply_lane, ["auto", "needs_you", "hand_off"]),
            gte(jobApplications.apply_lane_at, retryCutoff),
            like(jobApplications.ats_json, '%"tailored":true%'),
            notLike(jobApplications.ats_json, `%"cvFormat":${CV_FORMAT}%`),
            notLike(jobApplications.ats_json, '%"rebuild":"%'),
          ),
        ),
        isNull(jobApplications.applied_at),
        isNull(jobApplications.skipped_at),
        ne(jobApplications.liveness, "expired"),
        sql`length(coalesce(${jobApplications.description}, '')) > 0`,
      ),
    )
    .orderBy(sql`case when ${jobApplications.ats_json} is null then 0 when ${jobApplications.ats_json} like '%"tailored":true%' then 2 else 1 end`, asc(jobApplications.apply_lane_at))
    .limit(limit);
}

/**
 * Backfill (T-128): clear stale `LLM invocation failed` notes left on rows that later succeeded tailoring.
 * Requires `ats_json` to contain `"tailored":true` so a cover-letter-only status flip never loses its CV failure
 * reason, and leaves `updated_at` alone so daily "tailored today" counts stay accurate.
 */
export async function clearStaleTailorNotes(): Promise<number> {
  const cleared = await getDb()
    .update(jobApplications)
    .set({ tailor_note: null })
    .where(
      and(
        eq(jobApplications.tailor_status, "tailored"),
        like(jobApplications.tailor_note, `${CHAIN_DOWN_TAILOR_NOTE_PREFIX}%`),
        like(jobApplications.ats_json, '%"tailored":true%'),
      ),
    )
    .returning({ id: jobApplications.id });
  return cleared.length;
}
