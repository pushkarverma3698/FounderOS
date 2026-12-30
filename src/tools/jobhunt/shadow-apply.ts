/**
 * Shadow apply: prepare every newly caught role's form after each free sweep and route it to a lane
 * ================================================================================================
 * Decision 2026-11-14: apply to every role that passes all gates, as soon as it is caught. This is the shadow
 * half: it OPENS and FILLS each form (prepareApplicationForm, which never clicks Submit), decides the lane
 * (apply-lane.ts), stores it on the row and sends one summary. Nothing reaches an employer. Opening the form
 * is the liveness check. Off unless AUTO_APPLY_SHADOW=on.
 *
 * Auto-send (ADR-018 amendment 2026-11-15): a row routed `auto` is handed to `deps.autoSend` only when
 * AUTO_APPLY_SEND=on, the profile's /autoapply switch is on and `canAutoSend` passes. With no `autoSend` dep or
 * either switch off, this pass is exactly the shadow pass: nothing reaches an employer.
 *
 * One browser at a time, at most AUTO_APPLY_PREPARE_PER_RUN forms opened per run (default 5, oldest first), so a
 * sweep tick cannot stall. Workday and other unsupported hosts are routed from the URL alone, with no browser.
 */

import { listLaneCandidates, claimLaneRow, releaseLaneRow, recordLane, recordAggregatorDropped } from "../../db/job-apply-lane-queries.js";
import type { JobApplication } from "../../db/schema.js";
import { childLogger } from "../../infra/logger.js";
import { atsMinOverlap } from "../../core/config.js";
import { invisibleAutosendOn, invisibleHcaptchaAutosendOn } from "./captcha-detect.js";
import { HELD_RESOLVED_MARK, RECHECKED_MARK, macTouched, type BotCheckReopen, routeLane, selectShadowBatch, type LaneCandidateRow, type LaneInput, type LaneVerdict } from "./apply-lane.js";
import { autoSendEnvOn, envDefaultOn, canAutoSend, challengedHostCount, challengedHostReason, dailyCapFrom, type AutoSendHistory, type AutoSendOutcomeLite } from "./auto-send-rules.js";
import { hasPostClickChallenge, POST_CLICK_CHALLENGE_REASON } from "./held-submit.js";
import type { FormPlanSummary } from "./form-filled.js";
import { applyProfilePathFor, readApplyProfile, type ApplyProfile } from "./apply-profile.js";
import { readCandidateDossier, type CandidateDossier } from "./candidate-dossier.js";
import { atsGate, type AtsRecord } from "./ats-record.js";
import { realTailorDeps, tailorForRow, tailorPerRunCap, type TailorBudget } from "./ats-tailor.js";
import { classifyFormUrl } from "./form-platform.js";
import { resolveAggregatorRow } from "./aggregator-resolve.js";
import { storeEmployerUrl } from "./employer-posting-date.js";
import { rescreenForProfile } from "./location-rescreen.js";
import { hasNoEmployerLink, isAdzunaUrl, isArbeitnowUrl, isJobicyUrl, resolveEmployerApplyUrl } from "./aggregator-apply-url.js";
import { prepareApplicationForm } from "./form-runner.js";
import { listProfiles, type JobSearchProfile } from "./profile-config.js";
import { artifactDirForChat, resolveResumePdf } from "./resume-pdf.js";
import { AUTO_SEND_FAILED_MARK, AUTO_SENT_PREFIX, LOCK_BUSY_SKIP_DETAIL, urgentShadowRows, formatShadowSummary, type ShadowRoutedRow } from "./shadow-apply-report.js";
import { NOT_AUTO_SENT_MARKER } from "./apply-scoreboard.js";

/** What this pass reads off a job_applications row (a full JobApplication satisfies it). */
export type ShadowRow = Pick<JobApplication, "id" | "company" | "title" | "url" | "track"> &
  LaneCandidateRow &
  Partial<Pick<JobApplication, "description" | "ats_json">>;

const log = childLogger({ module: "shadow-apply" });
const DEFAULT_PER_RUN = 5;

export function shadowApplyEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  return envDefaultOn(env["AUTO_APPLY_SHADOW"]); // T-72: unset means on; "off" stops the pass
}

export function shadowPerRunCap(env: NodeJS.ProcessEnv = process.env): number {
  const n = Number.parseInt(env["AUTO_APPLY_PREPARE_PER_RUN"] ?? "", 10);
  return Number.isFinite(n) && n > 0 ? n : DEFAULT_PER_RUN;
}

export interface ShadowDeps {
  readonly now: () => Date;
  readonly profiles: () => readonly JobSearchProfile[];
  readonly loadProfile: (profileId: string) => Promise<ApplyProfile | null>;
  readonly loadDossier: (profileId: string) => Promise<CandidateDossier | undefined>;
  readonly resumeFor: (row: ShadowRow, profile: JobSearchProfile, applyProfile: ApplyProfile) => Promise<string | undefined>;
  readonly candidates: (profileId: string, now: Date, includeHeld?: boolean, botChecks?: BotCheckReopen | false) => Promise<readonly ShadowRow[]>;
  readonly claim: (id: string, now: Date) => Promise<boolean>;
  readonly record: (id: string, verdict: LaneVerdict, now: Date) => Promise<void>;
  /** Undo a claim on a row that was never recorded, so the next pass can retry it. Absent: the claim stays until its 24h window ends. */
  readonly release?: (id: string) => Promise<void>;
  readonly prepare: typeof prepareApplicationForm;
  /** Aggregator URL (Arbeitnow, Himalayas) to the employer's own form, or the input unchanged (aggregator-apply-url.ts). Absent: not tried. */
  readonly resolveUrl?: (url: string) => Promise<string>;
  /** The whole chain for one aggregator row (apply redirect, then employer name on the free boards) with the per-row outcome (T-58). Absent: `resolveUrl` only. */
  readonly resolveRow?: (row: ShadowRow) => Promise<{ readonly url: string | null; readonly outcome: string }>;
  /** Store a resolved employer URL on the row, so every later step prepares and sends to the same form. */
  readonly setUrl?: (id: string, url: string, outcome?: string) => Promise<void>;
  /** Audit row for an aggregator row left out for lack of an employer link (T-42). Absent: not recorded. */
  readonly recordDropped?: (id: string, profileId: string, outcome?: string) => Promise<void>;
  /** Tailor the CV and run the ATS check for one row (ats-tailor.ts). Absent: no tailoring. Never throws. */
  readonly tailorRow?: (row: ShadowRow, profile: JobSearchProfile, budget: TailorBudget) => Promise<AtsRecord | null>;
  /** Location-only flagged aggregator rows whose employer posting settles the Location gate (T-86). Absent: none. */
  readonly rescreenLocation?: (profile: JobSearchProfile, now: Date) => Promise<readonly ShadowRow[]>;
  readonly send: (html: string) => Promise<void>;
  /** The auto-send half, wired in src/jobs (the send path lives in src/gateway). Absent: shadow only. */
  readonly autoSend?: {
    readonly runtimeOn: (profileId: string) => Promise<boolean>;
    readonly history: (profileId: string, now: Date) => Promise<AutoSendHistory>;
    readonly send: (row: ShadowRow, profileId: string, summary: FormPlanSummary) => Promise<AutoSendOutcomeLite>;
  };
}

/** Same chain as the manual path (tailored, configured, rendered from cv.md); $0, no model call. */
async function resumeIfPresent(row: ShadowRow, profile: JobSearchProfile, applyProfile: ApplyProfile): Promise<string | undefined> {
  const { jobsChatId } = await import("../../infra/telegram-send.js");
  const out = await resolveResumePdf(row, profile, applyProfile, artifactDirForChat(jobsChatId()));
  if (out.ok) return out.pdfPath;
  log.warn({ rowId: row.id, reason: out.reason }, "Shadow apply: no resume PDF resolved; the resume field stays unanswered");
  // allow-failopen: no resume file only means the resume field is reported as unanswered.
  return undefined;
}

export function realShadowDeps(): ShadowDeps {
  return {
    now: () => new Date(),
    profiles: listProfiles,
    loadProfile: async (id) => {
      const read = await readApplyProfile(applyProfilePathFor(id));
      return read.ok ? read.profile : null;
    },
    loadDossier: async (id) => (await readCandidateDossier(id)) ?? undefined,
    resumeFor: resumeIfPresent,
    candidates: listLaneCandidates,
    claim: claimLaneRow,
    release: releaseLaneRow,
    record: (id, v, now) => recordLane(id, v.lane, v.reason, now),
    prepare: prepareApplicationForm,
    resolveUrl: (url) => resolveEmployerApplyUrl(url),
    resolveRow: (row) => resolveAggregatorRow(row),
    setUrl: storeEmployerUrl,
    recordDropped: recordAggregatorDropped,
    rescreenLocation: rescreenForProfile,
    tailorRow: async (row, profile, budget) => {
      const { jobsChatId } = await import("../../infra/telegram-send.js");
      return tailorForRow(realTailorDeps(), row, profile, artifactDirForChat(jobsChatId()), budget);
    },
    send: async (html) => {
      const { sendToJobsChat } = await import("../../infra/telegram-send.js");
      await sendToJobsChat(html, "HTML");
    },
  };
}

async function routeOne(
  deps: ShadowDeps,
  row: ShadowRow,
  jobsProfile: JobSearchProfile,
  profile: ApplyProfile,
  dossier: CandidateDossier | undefined,
): Promise<LaneInput> {
  const check = classifyFormUrl(row.url ?? "");
  if (!check.supported) return { kind: "failed", reason: check.reason, platform: null };
  try {
    const resumePath = await deps.resumeFor(row, jobsProfile, profile);
    // No coverLetterText: the letter is a paid call and shadow runs cost $0.
    const result = await deps.prepare(row.url ?? "", row.company, profile, resumePath ? { resumePath } : {}, dossier);
    return result.ok
      ? { kind: "prepared", platform: result.platform, summary: result.summary }
      : { kind: "failed", reason: result.reason, platform: result.platform ?? null };
  } catch (err) {
    // allow-failopen: a crashed form run is recorded on the row as a hand-off with its message.
    return { kind: "failed", reason: `form run crashed: ${(err as Error).message}`, platform: check.platform };
  }
}

/** Every laned row is tailored once, so a CV is ready when he opens it (T-53). The ats_json marker keeps it to one call per row. */
const wantsTailoring = (v: LaneVerdict): boolean => v.lane === "auto" || v.lane === "hand_off" || v.lane === "needs_you";

/** Tailor + ATS-check a row that qualifies, then apply the gate. A tailor failure leaves the verdict alone. */
async function tailorAndGate(
  deps: ShadowDeps,
  row: ShadowRow,
  profile: JobSearchProfile,
  verdict: LaneVerdict,
  budget: TailorBudget,
): Promise<{ readonly verdict: LaneVerdict; readonly ats: AtsRecord | null }> {
  if (!deps.tailorRow || !wantsTailoring(verdict)) return { verdict, ats: null };
  const ats = await deps.tailorRow(row, profile, budget);
  // needs_you already waits on him for a stated reason; an ATS fit line must not replace it (T-95).
  return { verdict: ats && verdict.lane !== "needs_you" ? atsGate(verdict, ats, atsMinOverlap()) : verdict, ats };
}

/** Hand an `auto` row to the send path when both switches and the rules allow it; returns the verdict to record and report. */
async function maybeAutoSend(
  deps: ShadowDeps,
  env: NodeJS.ProcessEnv,
  row: ShadowRow,
  profileId: string,
  verdict: LaneVerdict,
  summary: FormPlanSummary,
): Promise<LaneVerdict> {
  const auto = deps.autoSend;
  if (!auto || verdict.lane !== "auto" || !autoSendEnvOn(env)) return verdict;
  if (macTouched(row, deps.now())) return verdict; // T-103: the Mac/Claude lane may already have sent it
  try {
    const now = deps.now();
    const history = await auto.history(profileId, now);
    const hostHit = challengedHostCount(row.url, history);
    if (hostHit) {
      const handOff: LaneVerdict = { lane: "hand_off", reason: challengedHostReason(hostHit.host, hostHit.count) };
      await deps.record(row.id, handOff, deps.now());
      return handOff;
    }
    const decision = canAutoSend(
      row,
      { ...verdict, summary },
      { envOn: true, runtimeOn: await auto.runtimeOn(profileId), dailyCap: dailyCapFrom(env), now },
      history,
    );
    if (!decision.ok) {
      log.info({ rowId: row.id, reason: decision.reason }, "Auto-send not allowed for this row");
      const notSent: LaneVerdict = { lane: "auto", reason: `${verdict.reason}; ${NOT_AUTO_SENT_MARKER} ${decision.reason}` };
      await deps.record(row.id, notSent, deps.now()); // T-57: the row itself says why it was not attempted
      return notSent;
    }
    const out = await auto.send(row, profileId, summary);
    if (out.kind === "no-letter") {
      const needsYou: LaneVerdict = { lane: "needs_you", reason: out.detail };
      await deps.record(row.id, needsYou, deps.now());
      return needsYou;
    }
    if (out.kind === "sent" && out.result === "failed") {
      // T-57: nothing went out, so the founder finishes it by hand; the row leaves the auto lane with the reason.
      const handOff: LaneVerdict = { lane: "hand_off", reason: `${AUTO_SEND_FAILED_MARK} ${out.detail}` };
      await deps.record(row.id, handOff, deps.now());
      return handOff;
    }
    if (out.kind === "sent" && out.result === "unconfirmed" && hasPostClickChallenge(out.detail)) {
      const handOff: LaneVerdict = { lane: "hand_off", reason: POST_CLICK_CHALLENGE_REASON };
      await deps.record(row.id, handOff, deps.now());
      return handOff;
    }
    if (out.kind === "skipped") {
      // Lock contention means another caller (e.g. Mini App Submit) already owns the row; never stamp it as a refusal.
      if (out.detail === LOCK_BUSY_SKIP_DETAIL) return verdict;
      const notSent: LaneVerdict = { lane: "auto", reason: `${verdict.reason}; ${NOT_AUTO_SENT_MARKER} ${out.detail}` };
      await deps.record(row.id, notSent, deps.now());
      return notSent;
    }
    return { lane: "auto", reason: `${AUTO_SENT_PREFIX} ${out.detail}` };
  } catch (err) {
    // allow-failopen: a failed limit lookup or send crash leaves the row on the auto lane for the founder to send by hand.
    const message = (err as Error).message;
    log.error({ rowId: row.id, err: message }, "Auto-send step failed; nothing further sent for this row");
    const failed: LaneVerdict = { lane: "auto", reason: `${verdict.reason}; ${AUTO_SEND_FAILED_MARK} ${message}` };
    await deps.record(row.id, failed, deps.now()).catch((recordErr: Error) => {
      // allow-failopen: the crash is already logged and returned; a second DB failure must not abort the pass.
      log.warn({ rowId: row.id, err: recordErr.message }, "Could not record auto-send crash on the row");
    });
    return failed;
  }
}

export interface ShadowOutcome {
  /** Aggregator rows moved to the employer's own apply URL this pass. */
  readonly resolved: number;
  /** Aggregator rows with no employer link, recorded and left out before any tailoring or form run. */
  readonly dropped: number;
  readonly routed: readonly ShadowRoutedRow[];
  readonly opened: number;
}

const isAggregatorUrl = (url: string | null): boolean => !!url && (isArbeitnowUrl(url) || hasNoEmployerLink(url));
const NO_LINK_REASON = "No employer link found: the aggregator page gave none (or could not be read); left out before tailoring";

/** Default OFF: with it off the pass behaves exactly as before T-17 (no resolve, no stored URL, no drop, no count line). */
export const resolveAggregatorsOn = (env: NodeJS.ProcessEnv): boolean => (env["SHADOW_RESOLVE_AGGREGATORS"] ?? "").trim().toLowerCase() === "on";

/** Same switch as the evening batch (src/jobs/apply-evening-batch.ts, which tools must not import). */
const eveningDigestOn = (env: NodeJS.ProcessEnv): boolean => (env["APPLY_EVENING_BATCH"] ?? "").trim().toLowerCase() === "on";

/** Default OFF, and only effective with SHADOW_RESOLVE_AGGREGATORS on: a resolved aggregator row may duplicate a direct row, and the send guards are keyed by row id, not employer URL. */
export const resolvedAutoSendOn = (env: NodeJS.ProcessEnv): boolean => (env["AUTO_APPLY_SEND_RESOLVED"] ?? "").trim().toLowerCase() === "on";

/** The row with its employer URL when the aggregator gives one; null (with why) when it is still an aggregator page. Never guesses a URL. */
async function employerRow(deps: ShadowDeps, row: ShadowRow): Promise<{ readonly row: ShadowRow | null; readonly outcome: string }> {
  const url = row.url ?? "";
  let next: string | null;
  let outcome = "no employer link";
  if (deps.resolveRow) {
    const r = await deps.resolveRow(row);
    next = r.url;
    outcome = r.outcome;
  } else {
    // Jobicy has no employer link anywhere, so it is not fetched; the others get one attempt.
    next = deps.resolveUrl && !isJobicyUrl(url) && !isAdzunaUrl(url) ? await deps.resolveUrl(url) : url;
    if (next !== url) outcome = `resolved to ${new URL(next).host}`;
  }
  if (!next || next === url || isAggregatorUrl(next)) return { row: null, outcome };
  await deps.setUrl?.(row.id, next, outcome);
  return { row: { ...row, url: next }, outcome };
}

function markRechecked(v: LaneVerdict, on = true): LaneVerdict {
  return on && v.lane === "hand_off" && !v.reason.includes(RECHECKED_MARK) ? { ...v, reason: `${v.reason}; ${RECHECKED_MARK}` } : v;
}

/** One shadow pass over every profile. Never submits, never throws for one bad row. */
export async function runShadowApply(deps: ShadowDeps = realShadowDeps(), env: NodeJS.ProcessEnv = process.env): Promise<ShadowOutcome> {
  const cap = shadowPerRunCap(env);
  const routed: ShadowRoutedRow[] = [];
  const budget: TailorBudget = { left: tailorPerRunCap(env) };
  let opened = 0;
  let resolved = 0;
  let dropped = 0;
  for (const profile of deps.profiles()) {
    const applyProfile = await deps.loadProfile(profile.id);
    if (!applyProfile) {
      log.warn({ profile: profile.id }, "Shadow apply skipped: no usable apply profile");
      continue;
    }
    const dossier = await deps.loadDossier(profile.id);
    const now = deps.now();
    const rows: ShadowRow[] = [];
    const resolveOn = resolveAggregatorsOn(env);
    const claimed = new Set<string>();
    const fromAggregator = new Set<string>();
    // T-87: rows held while the resolved-send flag was off are re-opened once it is on.
    const reopenHeld = resolveOn && resolvedAutoSendOn(env);
    // T-103: pre-flag hCaptcha / reCAPTCHA Enterprise hand-offs are re-opened once, only while an invisible-send flag is on.
    const hcaptchaOn = invisibleHcaptchaAutosendOn(env);
    const recaptchaOn = invisibleAutosendOn(env);
    const reopenBotChecks: BotCheckReopen | false = hcaptchaOn || recaptchaOn ? { hcaptcha: hcaptchaOn, recaptcha: recaptchaOn, env } : false;
    const rescreened = resolveOn && deps.rescreenLocation ? await deps.rescreenLocation(profile, now) : [];
    const batch = selectShadowBatch(
      [...(await deps.candidates(profile.id, now, reopenHeld, reopenBotChecks)), ...rescreened],
      now,
      cap - opened,
      reopenHeld,
      reopenBotChecks,
    );
    // Direct rows open a browser for sure; reserve their slots before any aggregator row resolves into one.
    const directSlots = batch.filter((c) => (!resolveOn || !isAggregatorUrl(c.url)) && classifyFormUrl(c.url ?? "").supported).length;
    for (const candidate of batch) {
      if (!resolveOn || !isAggregatorUrl(candidate.url)) {
        rows.push(candidate);
        continue;
      }
      // A resolved row opens a browser, so it takes a slot like any other; the rest wait for the next pass.
      const resolvedSlots = rows.filter((r) => fromAggregator.has(r.id) && classifyFormUrl(r.url ?? "").supported).length;
      if (!isJobicyUrl(candidate.url ?? "") && !isAdzunaUrl(candidate.url ?? "") && cap - opened - directSlots - resolvedSlots <= 0) continue;
      try {
        // Claim first: a second overlapping pass must not resolve, store a URL or record over this one.
        if (!(await deps.claim(candidate.id, deps.now()))) continue;
        claimed.add(candidate.id);
        const { row: fixed, outcome } = await employerRow(deps, candidate);
        if (fixed) {
          resolved += 1;
          fromAggregator.add(fixed.id);
          rows.push(fixed);
        } else {
          dropped += 1;
          await deps.record(candidate.id, { lane: "hand_off", reason: `${NO_LINK_REASON} [${outcome}]` }, deps.now());
          await deps.recordDropped?.(candidate.id, profile.id, outcome).catch((err: Error) => {
            // allow-failopen: a lost drop count must not undo the recorded lane.
            log.warn({ rowId: candidate.id, err: err.message }, "Aggregator drop could not be recorded");
          });
        }
      } catch (err) {
        // allow-failopen: one row's DB error must not stop the pass; the row is released and retried next pass.
        log.error({ rowId: candidate.id, err: (err as Error).message }, "Aggregator row failed before preparing; releasing it");
        claimed.delete(candidate.id);
        fromAggregator.delete(candidate.id);
        const at = rows.findIndex((r) => r.id === candidate.id);
        if (at >= 0) rows.splice(at, 1);
        try {
          await deps.release?.(candidate.id);
        } catch (releaseErr) {
          // allow-failopen: the claim then lapses with its 24h window; nothing was sent.
          log.error({ rowId: candidate.id, err: (releaseErr as Error).message }, "Could not release the aggregator row claim");
        }
      }
    }
    // The claim nulls a re-opened row's lane in the DB, so the in-memory copy still says hand_off here.
    const reopenedBotCheck = new Set(rows.filter((r) => r.apply_lane === "hand_off").map((r) => r.id));
    for (const row of rows) {
      const needsBrowser = classifyFormUrl(row.url ?? "").supported;
      if (!claimed.has(row.id) && !(await deps.claim(row.id, deps.now()))) continue;
      if (needsBrowser) opened += 1;
      const input = await routeOne(deps, row, profile, applyProfile, dossier);
      const tailored = await tailorAndGate(deps, row, profile, routeLane(input), budget);
      const ats = tailored.ats;
      const blockSend = fromAggregator.has(row.id) && !resolvedAutoSendOn(env);
      const routedVerdict: LaneVerdict =
        blockSend && tailored.verdict.lane === "auto"
          ? { lane: "auto", reason: `${tailored.verdict.reason}; ${HELD_RESOLVED_MARK}` }
          : tailored.verdict;
      // T-103: every hand_off written for a re-opened row (also an auto-send failure) keeps the once-only mark.
      const rowDeps: ShadowDeps = reopenedBotCheck.has(row.id) ? { ...deps, record: (id, v, at) => deps.record(id, markRechecked(v), at) } : deps;
      await rowDeps.record(row.id, routedVerdict, deps.now());
      const verdict = input.kind === "prepared" && !blockSend ? await maybeAutoSend(rowDeps, env, row, profile.id, markRechecked(routedVerdict, reopenedBotCheck.has(row.id)), input.summary) : markRechecked(routedVerdict, reopenedBotCheck.has(row.id));
      routed.push({ company: row.company, title: row.title, profileId: profile.id, lane: verdict.lane, reason: verdict.reason, ...(ats ? { ats } : {}) });
    }
  }
  const aggregatorLine = resolved + dropped > 0 ? [`Aggregator rows: ${resolved} resolved to an employer form, ${dropped} left out (no employer link).`] : [];
  // With the evening batch on, its digest lists what waits for him, so a sweep message would only repeat it (T-32).
  const summary = eveningDigestOn(env) ? formatShadowSummary(urgentShadowRows(routed)) : formatShadowSummary(routed);
  // All-zero (nothing to hand off or answer) is logged only, never sent (T-82).
  const messages = summary === null ? [] : eveningDigestOn(env) ? summary : [...summary, ...aggregatorLine];
  if (summary === null) log.info({ routed: routed.length }, "Shadow apply: nothing needs the founder, no Telegram summary");
  for (const message of messages) {
    try {
      await deps.send(message);
    } catch (err) {
      // allow-failopen: rows are already recorded; a Telegram failure must not fail the sweep tick.
      log.error({ err: (err as Error).message }, "Shadow apply summary could not be sent; lanes are stored on the rows");
    }
  }
  log.info({ opened, routed: routed.length, resolved, dropped, cap }, "Shadow apply pass complete");
  return { routed, opened, resolved, dropped };
}
