/**
 * ATS fit record: what the tailoring pass learned about one row (pure, no I/O)
 * ===========================================================================
 * Stored as JSON text in `job_applications.ats_json`, shown as "ATS 62%, tailored yes" wherever the lane is shown,
 * and compared with APPLY_ATS_MIN_OVERLAP (a percent, 0 = record only) to hold a poor fit back from auto-send.
 * Missing skills are only ever listed here. They are never written into the CV.
 */

import type { LaneVerdict } from "./apply-lane.js";
import { parseReadiness, type CvReadiness } from "./cv-readiness.js";

export const MAX_ATS_SKILLS = 10;
/**
 * Version of the code that builds the CV file. Raise it when a fix must also reach CVs already made: the tailor
 * sweep then rebuilds open rows with a lower one (2 = T-161: intact skill lines, printed contact addresses).
 */
export const CV_FORMAT = 2;
/** Prefix tailorForRow writes into `ats.tailor` when every model in the free chain failed (tailor-cv.ts). */
export const CHAIN_DOWN_TAILOR_PREFIX = "failed LLM invocation failed";
/** Prefix written into `job_applications.tailor_note` when every model in the free chain failed. */
export const CHAIN_DOWN_TAILOR_NOTE_PREFIX = "LLM invocation failed";
const MAX_NOTE_CHARS = 200;

export interface AtsRecord {
  /** 0 to 1, CV-to-posting overlap before tailoring. Absent when nothing was measured. */
  readonly initialOverlapRatio?: number;
  /** 0 to 1, overlap of the tailored CV with the posting. Absent when tailoring did not produce a CV. */
  readonly finalOverlapRatio?: number;
  /** The track whose base CV was tailored. */
  readonly track?: string;
  readonly matchedSkills: readonly string[];
  readonly missingSkills: readonly string[];
  readonly tailored: boolean;
  /** `failed <reason>` when tailoring failed. */
  readonly tailor?: string;
  /** The CV_FORMAT the file was built with. Absent: before T-161. */
  readonly cvFormat?: number;
  /** What an ATS can read in the finished PDF. */
  readonly readiness?: CvReadiness;
  /** `failed <reason>` when rebuilding an older CV failed. The older file is still in use. */
  readonly rebuild?: string;
}

const pct = (ratio: number): number => Math.round(ratio * 100);

export function buildAtsRecord(input: {
  readonly ratio: number;
  readonly matched: readonly string[];
  readonly missing: readonly string[];
  readonly tailored: boolean;
  readonly tailor?: string;
  readonly finalRatio?: number;
  readonly track?: string;
  readonly readiness?: CvReadiness;
}): AtsRecord {
  const measured = input.matched.length + input.missing.length > 0;
  return {
    ...(measured ? { initialOverlapRatio: input.ratio } : {}),
    ...(input.finalRatio !== undefined ? { finalOverlapRatio: input.finalRatio } : {}),
    ...(input.track ? { track: input.track } : {}),
    matchedSkills: input.matched.slice(0, MAX_ATS_SKILLS),
    missingSkills: input.missing.slice(0, MAX_ATS_SKILLS),
    tailored: input.tailored,
    ...(input.tailor ? { tailor: input.tailor.slice(0, MAX_NOTE_CHARS) } : {}),
    ...(input.readiness ? { cvFormat: CV_FORMAT, readiness: input.readiness } : {}),
  };
}

/** True when the row's CV was built by older code and no rebuild has been tried. */
export function needsRebuild(ats: AtsRecord | null | undefined): boolean {
  return Boolean(ats?.tailored && (ats.cvFormat ?? 1) < CV_FORMAT && !ats.rebuild);
}

/** True when a prior ATS record failed only because the LLM chain was down (safe to retry on a later sweep). */
export function isChainDownAts(ats: AtsRecord | null | undefined): boolean {
  return Boolean(ats && !ats.tailored && ats.tailor?.startsWith(CHAIN_DOWN_TAILOR_PREFIX));
}

/** Read `ats_json` back. Anything malformed is "no record". */
export function parseAts(raw: string | null | undefined): AtsRecord | null {
  if (!raw) return null;
  try {
    const v = JSON.parse(raw) as Partial<AtsRecord> | null;
    if (typeof v !== "object" || v === null || typeof v.tailored !== "boolean") return null;
    const list = (x: unknown): string[] => (Array.isArray(x) ? x.filter((s): s is string => typeof s === "string") : []);
    const readiness = parseReadiness(v.readiness);
    return {
      ...(typeof v.initialOverlapRatio === "number" ? { initialOverlapRatio: v.initialOverlapRatio } : {}),
      ...(typeof v.finalOverlapRatio === "number" ? { finalOverlapRatio: v.finalOverlapRatio } : {}),
      ...(typeof v.track === "string" ? { track: v.track } : {}),
      matchedSkills: list(v.matchedSkills),
      missingSkills: list(v.missingSkills),
      tailored: v.tailored,
      ...(typeof v.tailor === "string" ? { tailor: v.tailor } : {}),
      ...(typeof v.cvFormat === "number" ? { cvFormat: v.cvFormat } : {}),
      ...(readiness ? { readiness } : {}),
      ...(typeof v.rebuild === "string" ? { rebuild: v.rebuild } : {}),
    };
  } catch {
    // allow-failopen: an unreadable ats_json only means the card shows no ATS tag.
    return null;
  }
}

/** "ATS 62%→71%, tailored yes" (or "ATS 62%, ..." when there is no second score; or "ATS n/a, tailored no"); a failure note is appended when present. */
export function formatAtsTag(ats: AtsRecord | null | undefined): string {
  if (!ats) return "";
  const first = ats.initialOverlapRatio === undefined ? "n/a" : `${pct(ats.initialOverlapRatio)}%`;
  const score = ats.finalOverlapRatio === undefined || ats.initialOverlapRatio === undefined ? first : `${first}→${pct(ats.finalOverlapRatio)}%`;
  const note = ats.tailor ? ` (tailor: ${ats.tailor})` : "";
  return `ATS ${score}, tailored ${ats.tailored ? "yes" : "no"}${note}`;
}

/**
 * A row below the minimum goes to hand_off with the numbers and the top gaps. No gate when the minimum is 0 or
 * nothing was measured: an unmeasured row is not a poor fit.
 */
export function atsGate(verdict: LaneVerdict, ats: AtsRecord, minPercent: number): LaneVerdict {
  if (minPercent <= 0 || ats.initialOverlapRatio === undefined) return verdict;
  const have = pct(ats.initialOverlapRatio);
  if (have >= minPercent) return verdict;
  const missing = ats.missingSkills.slice(0, 3).join(", ") || "none listed";
  return { lane: "hand_off", reason: `ATS fit ${have}% below ${minPercent}%; missing: ${missing}` };
}
