/**
 * FounderOS — proof that the lane is alive
 * ========================================
 * The free lane sweeps 48 times a day and most sweeps find nothing. That leaves
 * two failure directions that are indistinguishable from outside, and both are
 * silent by default:
 *
 *   · a healthy lane with a quiet market sends nothing
 *   · a broken lane that polled zero boards ALSO sends nothing
 *
 * The obvious fix — message every sweep — fails a different way. Forty-eight
 * identical "nothing new" pings a day is a channel the founder learns to swipe
 * away, and the one that says something different gets swiped with the rest.
 * So: anything genuinely new interrupts immediately, and quiet sweeps are rolled
 * up into one periodic ping that carries what it actually checked.
 *
 * Every function here is pure and takes `now`. The single mutable reference
 * lives in sweep-runner.ts, so this whole decision table is unit-testable
 * without a clock, a network, or a bot.
 */

import { cmd, esc, link } from "./telegram-format.js";
import { profileSelector } from "./profile-config.js";
import { dedupeKey } from "./filters.js";
import type { IngestLine } from "./ingest-batch.js";
import type { FreeFunnel } from "./free-ingest.js";
import { ZERO_PASS_STREAK_THRESHOLD, formatZeroPassAlert, newRoleRecently, zeroPassThreshold } from "./funnel-alert.js";

/** How long a quiet lane may go without saying anything at all. 24 h since 2026-11-07 (was 3 h): the audit found
 * about 5 quiet pings a day. A stopped lane still shows within a day; the funnel alert still fires at once. */
export const ALIVE_PING_INTERVAL_MS = 24 * 60 * 60 * 1000;

/** Rows named individually in a new-roles alert before it summarises the rest. */
export const NEW_ROWS_NAMED = 3;

export { ZERO_PASS_STREAK_THRESHOLD } from "./funnel-alert.js";

/**
 * How recently the EMPLOYER must have published a role for it to interrupt.
 *
 * 24 hours, and deliberately not `APPLY_QUEUE_MAX_AGE_HOURS`. That constant is
 * per-candidate and as wide as 14 days for the low-supply lane, because a
 * fortnight-old Dutch finance role is still worth showing in a brief the
 * founder chose to open. This one governs an INTERRUPTION, and the bar for
 * taking someone's attention is not the bar for appearing on a list he asked
 * for. Both lanes ping on the same "published since yesterday" rule.
 */
export const PUBLISH_FRESH_HOURS = 24;

/**
 * Split newly-stored rows into the ones worth an interrupt and the ones worth a line.
 *
 * `isNew` — the flag this alert used to fire on — is a fact about OUR tracker
 * (`existing === null`, screen.ts). It agrees with "newly published" on an
 * ordinary day, because median discovery lag is twelve minutes, and stops
 * agreeing the moment a board joins the registry: every posting on a new board
 * is `isNew`, including the ones published a month ago. The registry went
 * 1,312 → 3,223 on 2026-09-08, and the sweeps after that import announced
 * month-old roles as 🆕.
 *
 * A NULL PUBLICATION DATE COUNTS AS FRESH. An unknown date is not evidence of
 * age, and demoting it would silence every source that omits the field —
 * including `screen_job`, the founder pasting a posting he just found, which is
 * the one row he already knows is current. The same asymmetry `brief-assemble`
 * applies to `postedDays`: unknown is stated, never resolved against us.
 *
 * Pure, and takes `now`, like everything else in this file.
 */
export function splitByPublishFreshness(
  rows: readonly IngestLine[],
  now: Date,
  windowHours: number = PUBLISH_FRESH_HOURS,
): { readonly fresh: IngestLine[]; readonly backfill: IngestLine[] } {
  const cutoff = now.getTime() - windowHours * 3_600_000;
  const fresh: IngestLine[] = [];
  const backfill: IngestLine[] = [];
  for (const row of rows) {
    (!row.postedAt || row.postedAt.getTime() >= cutoff ? fresh : backfill).push(row);
  }
  return { fresh, backfill };
}

/**
 * The quiet half: roles we can now see that the employer published a while ago.
 *
 * NO EMOJI, NO "NEW", NO PER-ROW NAMES. Backfill is a fact about our coverage
 * improving, not about the market moving, and it arrives in bursts of forty
 * when a board is imported. Given the 🆕 treatment it would be the loudest
 * thing in the channel on precisely the days it matters least.
 *
 * It is still PRINTED. Discovering forty roles and mentioning none of them is
 * the silent drop this pipeline has paid for repeatedly — and it ends in a
 * command, because a line the founder cannot act on is a line he will learn to
 * skip.
 */
export function formatBackfillLine(count: number, candidateName?: string, selector = ""): string {
  const who = candidateName ? ` to ${esc(candidateName)}'s list` : " to your list";
  return (
    `+ ${count} older ${count === 1 ? "role" : "roles"} added${who} ` +
    `<i>(published more than ${PUBLISH_FRESH_HOURS}h ago, newly visible to us).</i>\n` +
    `→ /jobs${selector ? ` ${esc(selector)}` : ""} to see them ranked.`
  );
}

export interface HeartbeatState {
  /** Sweeps that found nothing since the last message of any kind. */
  readonly quietSweeps: number;
  /** Boards polled across those sweeps — the number that proves work happened. */
  readonly boardsPolled: number;
  /** When the founder last heard from this lane, epoch ms. */
  readonly lastMessageAt: number;
  /** Consecutive sweeps where 0 candidates reached screening/passed. */
  readonly zeroPassStreak: number;
  /** Last sweep's funnel diagnostic snapshot. */
  readonly lastFunnel: FreeFunnel | null;
  /** The streak's alert was already sent. Absent on old rows: a streak >= 6 then counts as sent. */
  readonly zeroPassAlerted?: boolean;
  /** When the retired-boards line last went out, epoch ms; persisted so a restart does not repeat it. */
  readonly retiredLineAt?: number;
}

export function initialHeartbeat(now: Date): HeartbeatState {
  return { quietSweeps: 0, boardsPolled: 0, lastMessageAt: now.getTime(), zeroPassStreak: 0, lastFunnel: null };
}

/**
 * The stage that took the survivors to ZERO — not the stage with the biggest
 * count.
 *
 * Those are different questions and only one of them is actionable. `stale` is
 * the first filter and is the largest stage on every real sweep this lane has
 * ever run (25,139 of 46,991 on 2026-09-06), on a healthy day and during a total
 * outage alike — a number that reads identically in both states says nothing
 * about either. This alert exists ONLY to explain a closed funnel, so it must
 * name the gate the last survivor died at.
 *
 * MEASURED, 2026-09-06: the free lane produced zero rows for thirty hours while
 * seven postings a sweep reached the final gate and were dropped as `bodyless`
 * (six Lever postings whose HTML body the mapper did not read). Under the old
 * rule this alert would have blamed 25,139 stale postings and sent the founder
 * to the freshness window, which was working correctly.
 *
 * Returns null when the funnel is not closed: a lane that screened something has
 * nothing to explain.
 */
export function funnelClosingStage(
  funnel: FreeFunnel | null | undefined,
): { reason: string; count: number } | null {
  if (!funnel || funnel.screened > 0) return null;

  // PIPELINE ORDER, not any other order — the walk below is only meaningful if
  // it matches the order runFreeIngest actually applies the gates in.
  const stages: Array<{ reason: string; count: number }> = [
    { reason: "undated publication", count: funnel.undated },
    { reason: "stale age cutoff", count: funnel.stale },
    { reason: "off-track title", count: funnel.offTrack },
    { reason: "outside target market", count: funnel.offMarket },
    { reason: "already known in tracker", count: funnel.known },
    { reason: "no body description", count: funnel.bodyless },
  ];

  let remaining = funnel.seen;
  let closer: { reason: string; count: number } | null = null;
  for (const stage of stages) {
    if (stage.count === 0) continue;
    remaining -= stage.count;
    closer = stage;
    if (remaining <= 0) break;
  }
  return closer;
}

/**
 * Fold a sweep that found nothing into the state, and say whether it is time to
 * prove the lane is alive or raise a zero-pass streak alert.
 */
export function afterQuietSweep(
  state: HeartbeatState,
  boardsPolled: number,
  arg3?: Date | FreeFunnel | null,
  arg4?: Date | string | null,
  arg5?: string | null,
  arg6?: { candidateName: string; id?: string } | null,
  /** FUNNEL_ALERT_QUIET_DAY on: the newest stored role from ANY lane (null = unknown). Absent = flag off = beta behaviour. */
  quietDay?: { readonly lastNewRoleAt: Date | null },
): { readonly next: HeartbeatState; readonly ping: string | null } {
  let funnel: FreeFunnel | null = null;
  let currentNow: Date;
  let sheetLink: string | null = null;
  let profile: { candidateName: string; id?: string } | null = null;

  if (arg3 instanceof Date) {
    currentNow = arg3;
    sheetLink = (arg4 as string | null) ?? null;
    profile = (arg5 as { candidateName: string; id?: string } | null) ?? null;
  } else {
    funnel = arg3 ?? null;
    currentNow = (arg4 as Date) ?? new Date();
    sheetLink = arg5 ?? null;
    profile = arg6 ?? null;
  }

  const zeroPass = funnel ? funnel.screened === 0 : true;
  const newStreak = zeroPass ? state.zeroPassStreak + 1 : 0;

  // Legacy rows have no flag: a streak already past 6 was alerted under the old strict `=== 6` rule.
  const alerted = state.zeroPassAlerted ?? state.zeroPassStreak >= ZERO_PASS_STREAK_THRESHOLD;

  const pending: HeartbeatState = {
    quietSweeps: state.quietSweeps + 1,
    boardsPolled: state.boardsPolled + boardsPolled,
    lastMessageAt: state.lastMessageAt,
    zeroPassStreak: newStreak,
    lastFunnel: funnel ?? state.lastFunnel,
    zeroPassAlerted: zeroPass ? alerted : false,
    ...(state.retiredLineAt === undefined ? {} : { retiredLineAt: state.retiredLineAt }),
  };

  const who = profile?.candidateName ? ` for ${esc(profile.candidateName)}` : "";

  // Zero-pass streak alert, once per streak. `>=` plus a sent flag (not `===`) because the threshold moves:
  // a weekend streak that crosses into Monday must still alert, or it is deleted for the rest of the outage.
  // Only the DIAGNOSIS varies by closing stage, never whether the alert fires: suppressing a dedup-only streak
  // would delete the alert, since a frozen board cache looks the same as a flat market. Policy: funnel-alert.ts.
  const effective = funnel ?? state.lastFunnel;
  const top = funnelClosingStage(effective);
  if (zeroPass && !alerted && newStreak >= zeroPassThreshold(currentNow, effective, top) && !(quietDay && newRoleRecently(quietDay.lastNewRoleAt, currentNow))) {
    return {
      next: { ...pending, zeroPassAlerted: true, lastMessageAt: currentNow.getTime() },
      ping: formatZeroPassAlert(newStreak, effective, top, who, quietDay !== undefined),
    };
  }

  if (currentNow.getTime() - state.lastMessageAt < ALIVE_PING_INTERVAL_MS) {
    return { next: pending, ping: null };
  }

  return {
    // The ping resets ONLY what it just reported — the quiet-sweep counters and
    // the clock. `zeroPassStreak` deliberately survives it.
    //
    // It did not until 2026-09-07, when `initialHeartbeat` zeroed the streak
    // here too, and the two rules beat against each other: streak reaches 6 →
    // ⚠ funnel alert → three hours later an unrelated liveness ping clears the
    // streak → six more quiet sweeps → the same ⚠ alert again, for ever.
    // Measured in the founder's real chat over 5.7 days (MTProto, 800 messages):
    // 13 alerts for Pushkar and 6 for Tashi on a median 6.5-hour cycle, in a
    // window where Pushkar's lane passed 83 genuine new roles. A closed funnel
    // is one event and gets one alert; only a sweep that actually passes
    // something (`zeroPass === false`, at the top of this function) reopens it.
    next: { ...initialHeartbeat(currentNow), zeroPassStreak: newStreak, lastFunnel: pending.lastFunnel, zeroPassAlerted: alerted, ...(state.retiredLineAt === undefined ? {} : { retiredLineAt: state.retiredLineAt }) },
    ping: formatAlivePing(pending, sheetLink, profile),
  };
}

/**
 * Record that the founder was just told something real.
 */
export function afterSpokenSweep(now: Date): HeartbeatState {
  return initialHeartbeat(now);
}

/**
 * The quiet-period ping.
 */
export function formatAlivePing(state: HeartbeatState, sheetLink: string | null, profile?: { candidateName: string; id?: string } | null): string {
  const sweeps = state.quietSweeps;
  const top = funnelClosingStage(state.lastFunnel);
  const dropInfo = top ? ` The last ${top.count.toLocaleString()} died at: ${top.reason}.` : "";
  const who = profile?.candidateName ? ` for ${esc(profile.candidateName)}` : "";
  return (
    `✅ <b>Job lane alive${who}</b> — ${sweeps} sweep${sweeps === 1 ? "" : "s"} since the last update, ` +
    `${state.boardsPolled.toLocaleString()} board checks, nothing new that cleared screening.${dropInfo}` +
    (sheetLink ? `\n${sheetLink}` : "") +
    `\n${nextStepLine(profile?.id ? profileSelector({ id: profile.id, candidateName: profile.candidateName }) : "")}`
  );
}

/**
 * What to do next, named as commands rather than implied.
 *
 * UNCONDITIONAL, and that is the point. Until 2026-08-21 this tail was a Google
 * Sheet link — and because the Sheet was never configured, `sheetLink` was null
 * on every sweep and the founder was told to "ask for the job brief", which is a
 * phrase, not a control. `/draft` and `/applied` were not invoked once in seven
 * days of logs. An alert whose call to action is a sentence someone has to
 * rephrase is an alert that ends in nothing.
 */
export function nextStepLine(selector = ""): string {
  const s = selector ? ` ${esc(selector)}` : "";
  return `→ /jobs${s} for the ranked list · /csv${s} for the file · /draft${s} &lt;n&gt; to apply`;
}

/**
 * The alert for rows that are BOTH new and worth acting on.
 *
 * TAKES FLAGS AS WELL AS PASSES, since 2026-09-08 (founder: "the roles should be
 * alerted every time we pass them, whenever we find new roles"). The caller used
 * to filter to `outcome === "pass"`, which for the NL-finance lane is close to
 * nothing — her employers are largely not IND-recognised sponsors and Dutch ads
 * routinely state no salary, so most of her rows carry a flag, land in ASK, get
 * ranked into her brief and were never announced. Measured 2026-09-07: two roles
 * ranked, zero messages, and the liveness ping saying "nothing new that cleared
 * screening" directly above them.
 *
 * The headline no longer says "passed screening", because for a flagged row that
 * would be false — the one thing this whole lane may not do. It says how many
 * were found and splits them, so the count is honest and the split is the part
 * the founder acts on: a clear row takes `/draft`, a flagged one takes a question.
 */
export interface NewRowsAlertOptions {
  /**
   * Roles found in the same sweep that the employer published more than
   * PUBLISH_FRESH_HOURS ago. Counted here rather than sent as a second message:
   * dropping them when fresh rows exist would be a silent loss, and a separate
   * ping for them would double the sweep's notification count.
   */
  readonly backfill?: number;
  /** `profileSelector(profile)`: printed in every suggested command, empty for the default profile. */
  readonly selector?: string;
  /**
   * `dedupeKey(company, title)` → the row's stable short id (`shortJobId`).
   *
   * THE ROLE'S OWN ID, not a position. This used to be the pinned `brief_rank`, which is re-pinned on every
   * render: an alert read three days later resolved `/draft 4` to whatever the queue had at 4 by then, a
   * tailored application about the wrong company, sent from a tap. An id keeps pointing at the same role.
   *
   * Keyed on `dedupeKey` because that is the identity the database uses; an alert row and a stored row are
   * the same posting or they are not, and no second notion of sameness is allowed to decide it.
   *
   * A missing entry prints no command: a company name with nothing to tap is the honest rendering of a row
   * that could not be found.
   */
  readonly ids?: ReadonlyMap<string, string>;
  /** How many rows to name before summarising the rest. Defaults to NEW_ROWS_NAMED; a batched message names more. */
  readonly named?: number;
  /** Roles that exist but are not in `rows` (a batch buffer past its cap): counted in the heading and the "+ N more" line. */
  readonly extra?: number;
}

export function formatNewRowsAlert(
  rows: readonly IngestLine[],
  sheetLink: string | null,
  candidateName?: string,
  opts: NewRowsAlertOptions = {},
): string {
  const named = rows.slice(0, opts.named ?? NEW_ROWS_NAMED);
  const total = rows.length + (opts.extra ?? 0);
  const sel = opts.selector ? ` ${opts.selector}` : "";
  // The mark is the row's own status, so a flagged company is visibly a question
  // rather than a recommendation. The title is the LINK and `/draft N` follows
  // it, so the ping → application path is one tap instead of four steps through
  // `/jobs` (B6).
  const lines = named
    .map((r) => {
      const mark = r.outcome === "pass" ? "✅" : "❓";
      const id = opts.ids?.get(dedupeKey(r.company, r.title));
      const action = id === undefined ? "" : ` · ${cmd(`/draft${sel} ${id}`)}`;
      return `${mark} <b>${esc(r.company)}</b> — ${link(r.title, r.url ?? null)}${action}`;
    })
    .join("\n");
  const rest = total > named.length ? `\n<i>+ ${total - named.length} more.</i>` : "";
  const backfill =
    (opts.backfill ?? 0) > 0
      ? `\n<i>+ ${opts.backfill} older ${opts.backfill === 1 ? "role" : "roles"} also added ` +
        `(published earlier, newly visible to us).</i>`
      : "";

  // NAMED once there is more than one candidate. Two identical "3 new roles"
  // alerts thirty minutes apart, for two different people, is a channel the
  // founder learns to ignore — and acting on the wrong one costs an application.
  const who = candidateName ? ` for ${esc(candidateName)}` : "";

  const cleared = rows.filter((r) => r.outcome === "pass").length;
  const asking = rows.length - cleared;
  const split = [
    cleared > 0 ? `${cleared} cleared every check` : null,
    asking > 0 ? `${asking} need${asking === 1 ? "s" : ""} a question first` : null,
  ]
    .filter((part): part is string => part !== null)
    .join(" · ");

  return (
    `🆕 <b>${total} new role${total === 1 ? "" : "s"}${who}</b>\n` +
    `<i>${split}</i>\n` +
    lines +
    rest +
    backfill +
    (sheetLink ? `\n\n${sheetLink}` : "") +
    `\n\n${nextStepLine(opts.selector)}`
  );
}

/** The link line, or nothing when the Sheet is not configured yet. */
export function sheetLine(url: string | null): string | null {
  return url === null ? null : `📊 <a href="${url}">Open the job sheet</a>`;
}
