/**
 * FounderOS — Candidate Reference Dossier & Learned Question Bank
 * ===============================================================
 * One reference document per candidate (`candidate-dossier.md` for default,
 * `candidate-dossier-<profileId>.md` for any other profile) plus a learned
 * `question_bank` in `apply-profile-<profileId>.json`.
 *
 * Pure parsing, normalisation, and option matching live at the top; file I/O
 * sits at the bottom (`STANDARDS.md` §2).
 */

import * as fs from "node:fs/promises";
import { dirname, join } from "node:path";
import {
  APPLY_PROFILE_PATH,
  type ApplyProfile,
} from "./apply-profile.js";
import { atomicWrite } from "./atomic-write.js";
import { buildDefaultDossierMarkdown } from "./dossier-template.js";
import { DEFAULT_PROFILE_ID } from "./profile-config.js";
import { employerFromTitleAnswer, parseHighestDegree, PROFILE_FIELD_RULES, storedDegree, type SemanticRule } from "./education-answer.js";

export { buildDefaultDossierMarkdown };

/** Minimum option text length for substring matching to avoid single-letter collisions. */
export const MIN_SUBSTRING_MATCH_CHARS = 3;

export interface CandidateDossier {
  readonly facts: Readonly<Record<string, string>>;
  readonly qaPairs: Readonly<Record<string, string>>;
  readonly sections: Readonly<Record<string, string>>;
  readonly rawText: string;
}

export interface LearnedMatch {
  readonly kind: "value" | "choose";
  readonly value: string;
  readonly source: string;
}

/**
 * Where a candidate's reference dossier markdown lives on disk.
 * Scoped per `profileId` so Pushkar, Tashi, and any future candidate stay isolated.
 */
export function candidateDossierPathFor(profileId: string = DEFAULT_PROFILE_ID): string {
  const baseProfile = process.env["APPLY_PROFILE_PATH"]?.trim() || APPLY_PROFILE_PATH;
  const dir = dirname(baseProfile);
  return profileId === DEFAULT_PROFILE_ID
    ? join(dir, "candidate-dossier.md")
    : join(dir, `candidate-dossier-${profileId}.md`);
}

/** Normalise a form question or label into a stable lookup key. */
export function normalizeQuestionKey(raw: string): string {
  return raw
    .toLowerCase()
    .replace(/\((?:required|optional|verplicht|optioneel)\)/gi, " ")
    .replace(/[^a-z0-9\s]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

const PLACEHOLDER_OPTION = /^(?:select\b|please select|choose\b|--|none\b|n\/a$)/i;

/**
 * Match a desired answer string against a closed list of form options (`<select>`, radio, checkbox).
 * Returns the exact option text when unambiguous, or `null` when 0 or 2+ options match.
 */
export function matchChoiceOption(desiredAnswer: string, options: readonly string[]): string | null {
  const cleanDesired = desiredAnswer.trim();
  if (!cleanDesired) return null;
  const normDesired = normalizeQuestionKey(cleanDesired);
  const realOptions = options.map((o) => o.trim()).filter((o) => o.length > 0 && !PLACEHOLDER_OPTION.test(o));
  if (realOptions.length === 0) return null;

  const exact = realOptions.filter(
    (o) => o.toLowerCase() === cleanDesired.toLowerCase() || normalizeQuestionKey(o) === normDesired,
  );
  if (exact.length === 1) return exact[0]!;

  const isYes = /^(?:yes|true|ja|y)$/i.test(normDesired);
  const isNo = /^(?:no|false|nee|n)$/i.test(normDesired);
  if (isYes || isNo) {
    const prefix = isYes ? /^(?:yes|ja)\b/i : /^(?:no|nee)\b/i;
    const boolMatches = realOptions.filter((o) => prefix.test(o));
    if (boolMatches.length === 1) return boolMatches[0]!;
  }

  if (normDesired.length >= MIN_SUBSTRING_MATCH_CHARS) {
    const subMatches = realOptions.filter((o) => {
      const normOpt = normalizeQuestionKey(o);
      return normOpt.includes(normDesired) || (normOpt.length >= MIN_SUBSTRING_MATCH_CHARS && normDesired.includes(normOpt));
    });
    if (subMatches.length === 1) return subMatches[0]!;
    // "India" also hits "British Indian Ocean Territory": keep the options naming it as a whole word.
    const wholeWord = subMatches.filter((o) => ` ${normalizeQuestionKey(o)} `.includes(` ${normDesired} `));
    if (wholeWord.length === 1) return wholeWord[0]!;
  }

  return null;
}

/** `- **Label**: answer`, where the label may itself hold `*`, `?` or `:` ("Are you based in …?*"). */
export const BOLD_KV = /^[-*•]?\s*\*\*(.+?)\*\*\s*[:=]\s*(.+)$/;

/** Parse a candidate reference dossier Markdown document; a later line for the same key beats an earlier one. */
export function parseDossierMarkdown(markdown: string): CandidateDossier {
  const facts: Record<string, string> = {};
  const qaPairs: Record<string, string> = {};
  const sections: Record<string, string> = {};

  let currentSection = "header";
  const sectionLines: Record<string, string[]> = { header: [] };
  let pendingQuestion: string | null = null;

  for (const rawLine of markdown.split(/\r?\n/)) {
    const line = rawLine.trim();
    const headingMatch = /^(#{1,3})\s+(.+)$/.exec(line);
    if (headingMatch) {
      currentSection = normalizeQuestionKey(headingMatch[2]!);
      sectionLines[currentSection] ??= [];
      pendingQuestion = null;
      continue;
    }

    sectionLines[currentSection] ??= [];
    sectionLines[currentSection]!.push(rawLine);
    if (!line) continue;

    const qMatch = /^(?:[-*]\s*)?(?:\*\*?)?q(?:uestion)?(?:\*\*?)?\s*:\s*(.+)$/i.exec(line);
    if (qMatch) {
      pendingQuestion = normalizeQuestionKey(qMatch[1]!);
      continue;
    }
    const aMatch = /^(?:[-*]\s*)?(?:\*\*?)?a(?:nswer)?(?:\*\*?)?\s*:\s*(.+)$/i.exec(line);
    if (aMatch && pendingQuestion) {
      qaPairs[pendingQuestion] = aMatch[1]!.trim();
      pendingQuestion = null;
      continue;
    }

    const boldMatch = BOLD_KV.exec(line);
    const kvMatch = boldMatch ?? /^(?:[-*•]\s*)?(?:\*\*([^*]+)\*\*|([^:=?]+(?:\?)?))\s*[:=]\s*(.+)$/.exec(line);
    if (kvMatch) {
      const rawKey = (kvMatch[1] ?? kvMatch[2] ?? "").trim();
      const val = (boldMatch ? boldMatch[2]! : kvMatch[3]!).trim();
      const normKey = normalizeQuestionKey(rawKey);
      if (normKey && val) {
        if (rawKey.includes("?") || currentSection.includes("question") || currentSection.includes("learned")) {
          qaPairs[normKey] = val;
        } else {
          facts[normKey] = val;
          qaPairs[normKey] = val;
        }
      }
    }
  }

  for (const [sec, lines] of Object.entries(sectionLines)) {
    const joined = lines.join("\n").trim();
    if (joined) sections[sec] = joined;
  }

  return { facts, qaPairs, sections, rawText: markdown };
}

/** Phrases (normalised, matched at a word start) that ask when the candidate can start. */
export const NOTICE_PHRASES: readonly string[] = [
  "notice period", "opzegtermijn", "how soon can you join", "how soon can you start", "when can you start",
  "when can you join", "earliest start date", "start date", "joining time", "time to join", "availability", "beschikbaar",
];

/** A currency other than EUR named in a salary question or answer. */
const NON_EUR_CURRENCY = /\b(inr|lpa|ctc|lakhs?|lacs?|crores?|rupees?|rs\.?|usd|gbp|chf|sgd|aud|cad|aed|pln|sek|nok|dkk)\b|[₹$£]/i;

/** "how/where did you learn about this job": bare "learn" also matches "where did you learn to code", so the ask must name the job or company. */
const LEARN_ABOUT: readonly string[] = ["how did you learn", "where did you learn"].flatMap((lead) =>
  [`${lead} about us`, ...["this", "the", "our"].flatMap((det) => ["job", "role", "position", "company", "opening", "opportunity", "vacancy"].map((noun) => `${lead} about ${det} ${noun}`))],
);

const SEMANTIC_RULES: readonly SemanticRule[] = [
  {
    name: "noticePeriod",
    phrases: NOTICE_PHRASES,
    resolve: (p, d) =>
      d?.facts["notice period"] ??
      d?.facts["availability"] ??
      p.answers?.notice_period_detail ??
      (p.answers?.notice_period_days !== undefined
        ? p.answers.notice_period_days === 0 ? "Immediately" : `${p.answers.notice_period_days} days`
        : undefined),
  },
  {
    name: "salary",
    phrases: ["salary", "compensation", "ctc", "pay expectation", "remuneration", "salaris", "salarisindicatie", "gross annual"],
    excludes: ["current"],
    // The stored expectation is EUR. An INR/LPA/USD question gets no bare EUR number (Entrata INR form got "52284", 2026-11-15).
    resolve: (p, d, question) => {
      const v = d?.facts["salary expectation"] ?? d?.facts["expected salary"] ?? d?.facts["salary"] ??
        (p.answers?.salary_floor_eur_year !== undefined ? String(p.answers.salary_floor_eur_year) : undefined);
      return v !== undefined && NON_EUR_CURRENCY.test(question) && !NON_EUR_CURRENCY.test(v) ? undefined : v;
    },
  },
  {
    name: "willingToRelocate",
    phrases: ["willing to relocate", "open to relocation", "relocate to", "bereid om te verhuizen"],
    resolve: (p, d) =>
      d?.facts["willing to relocate"] ??
      (p.answers?.willing_to_relocate !== undefined ? (p.answers.willing_to_relocate ? "Yes" : "No") : undefined),
  },
  {
    name: "needsRelocation",
    phrases: ["need relocation", "require relocation", "relocation assistance", "relocation support"],
    resolve: (p, d) =>
      d?.facts["needs relocation"] ??
      (p.answers?.needs_relocation !== undefined ? (p.answers.needs_relocation ? "Yes" : "No") : undefined),
  },
  {
    name: "github",
    phrases: ["github", "git profile", "code repository"],
    resolve: (p, d) =>
      p.answers?.github ?? d?.facts["github"] ?? (p.website?.toLowerCase().includes("github.com") ? p.website : undefined),
  },
  {
    name: "currentCompany",
    phrases: ["current company", "current employer", "present employer", "huidige werkgever", "most recent employer"],
    // The title-employer answer ("QA Engineer at Sample Corp", question bank q27) holds the employer too.
    resolve: (p, d) =>
      p.answers?.current_company ?? d?.facts["current company"] ?? d?.facts["current employer"] ??
      employerFromTitleAnswer(d?.qaPairs["current or most recent job title and employer"] ?? d?.facts["current or most recent job title and employer"]) ?? undefined,
  },
  {
    name: "currentTitle",
    phrases: ["current title", "current role", "current job title", "present title", "huidige functie"],
    resolve: (p, d) => p.answers?.current_title ?? d?.facts["current title"] ?? d?.facts["current role"],
  },
  {
    name: "highestDegree",
    phrases: ["highest degree", "level of education", "highest education", "education level", "opleidingsniveau"],
    resolve: (p, d) => p.answers?.highest_degree ?? d?.facts["highest degree"] ?? d?.facts["education"],
  },
  {
    name: "university",
    phrases: ["university", "school", "college", "alma mater", "universiteit", "hogeschool"],
    resolve: (p, d) => p.answers?.university ?? d?.facts["university"] ?? parseHighestDegree(storedDegree(p, d)).school,
  },
  ...PROFILE_FIELD_RULES,
  {
    name: "city",
    phrases: ["city", "current city", "stad", "woonplaats"],
    resolve: (p, d) => p.answers?.location_city ?? d?.facts["city"] ?? d?.facts["location city"],
  },
  {
    name: "country",
    phrases: ["country", "country of residence", "land"],
    resolve: (p, d) => p.answers?.location_country ?? d?.facts["country"] ?? d?.facts["location country"],
  },
  {
    name: "referralSource",
    phrases: ["how did you hear", "where did you hear", "how did you find", ...LEARN_ABOUT, "source", "hoe heb je ons gevonden"],
    excludes: ["open source"],
    resolve: (p, d) => p.answers?.referral_source ?? d?.facts["how did you hear about us"] ?? d?.facts["referral source"],
  },
];

/** Default answers to "how did you hear about us": LinkedIn where the list has it, else the company website. */
const REFERRAL_DEFAULTS: readonly string[] = ["LinkedIn", "Company website", "Company careers page", "Careers page", "Corporate website"];
const REFERRAL_ASKS = ["how did you hear", "where did you hear", "how did you find", ...LEARN_ABOUT, "hoe heb je ons gevonden"];
export const isReferralQuestion = (normKey: string): boolean => REFERRAL_ASKS.some((p) => hasPhrase(normKey, p));

/** The last `question_bank` entry for this normalised question: `recordLearnedAnswer` appends the newest. */
function latestBankEntry(profile: ApplyProfile, normKey: string): { readonly key: string; readonly value: string } | null {
  let latest: { key: string; value: string } | null = null;
  for (const [k, v] of Object.entries(profile.question_bank ?? {})) {
    if (normalizeQuestionKey(k) === normKey && v.trim()) latest = { key: k, value: v.trim() };
  }
  return latest;
}

/** The candidate's own answer to exactly this question: `question_bank` first, then the dossier. */
export function explicitAnswerFor(
  question: string,
  profile: ApplyProfile,
  dossier?: CandidateDossier,
): { readonly value: string; readonly source: string } | null {
  const normKey = normalizeQuestionKey(question);
  if (!normKey) return null;
  const bank = latestBankEntry(profile, normKey);
  if (bank) return { value: bank.value, source: `question_bank ("${bank.key}")` };
  const qa = dossier?.qaPairs[normKey]?.trim();
  if (qa) return { value: qa, source: `dossier Q&A ("${normKey}")` };
  const fact = dossier?.facts[normKey]?.trim();
  return fact ? { value: fact, source: `dossier fact ("${normKey}")` } : null;
}

/** Compare first lines only: the dossier keeps one line of a multi-line answer. */
const answerKey = (s: string): string => normalizeQuestionKey(s.trim().split(/\r?\n/)[0]!) || s.trim();

/** Why question_bank and the dossier disagree (nothing says which one is newer, so the form asks), or null. */
export function storedAnswerConflict(question: string, profile: ApplyProfile, dossier?: CandidateDossier): string | null {
  const normKey = normalizeQuestionKey(question);
  const bank = normKey ? latestBankEntry(profile, normKey) : null;
  const doc = dossier?.qaPairs[normKey]?.trim() || dossier?.facts[normKey]?.trim();
  if (!bank || !doc || answerKey(bank.value) === answerKey(doc)) return null;
  return `question_bank ("${bank.key}") and the candidate dossier hold different answers to this question, so it is asked instead of guessed`;
}

/** A phrase matches at a word start, so "city" never fires inside "ethnicity". */
const hasPhrase = (normKey: string, phrase: string): boolean => ` ${normKey}`.includes(` ${phrase}`);

/** Look up an answer for `question` from `question_bank`, `dossier`, or `profile.answers`. */
export function lookupLearnedAnswer(
  question: string,
  options: readonly string[] | undefined,
  profile: ApplyProfile,
  dossier?: CandidateDossier,
): LearnedMatch | null {
  const normKey = normalizeQuestionKey(question);
  if (!normKey) return null;

  const explicit = explicitAnswerFor(question, profile, dossier);
  let rawAnswer = explicit?.value;
  let source = explicit?.source ?? "";
  let pick: ((value: string, options: readonly string[]) => string | null) | undefined;

  if (!rawAnswer) {
    for (const rule of SEMANTIC_RULES) {
      const asked = rule.phrases.some((p) => hasPhrase(normKey, p)) || (rule.exact?.includes(normKey) ?? false);
      if (asked && !rule.excludes?.some((p) => hasPhrase(normKey, p))) {
        const resolved = rule.resolve(profile, dossier, question);
        if (resolved && resolved.trim()) {
          rawAnswer = resolved.trim();
          source = `dossier/profile rule (${rule.name})`;
          pick = rule.pick;
          break;
        }
      }
    }
  }

  if (!rawAnswer && isReferralQuestion(normKey)) {
    // Signed-off default (T-55): a stored referral source always wins; this only fills the gap.
    const chosen = options && options.length > 0 ? REFERRAL_DEFAULTS.map((d) => matchChoiceOption(d, options)).find((o) => o !== null && o !== undefined) : REFERRAL_DEFAULTS[1];
    return chosen ? { kind: options && options.length > 0 ? "choose" : "value", value: chosen, source: "dossier/profile rule (referralSourceDefault)" } : null;
  }

  if (!rawAnswer) return null;

  if (options && options.length > 0) {
    const chosen = (pick ?? matchChoiceOption)(rawAnswer, options);
    if (chosen) return { kind: "choose", value: chosen, source };
    if (!explicit && isReferralQuestion(normKey)) {
      const fallback = REFERRAL_DEFAULTS.map((d) => matchChoiceOption(d, options)).find((o) => o !== null && o !== undefined);
      if (fallback) return { kind: "choose", value: fallback, source: "dossier/profile rule (referralSourceDefault)" };
    }
    return null;
  }

  return { kind: "value", value: rawAnswer, source };
}

export async function readCandidateDossier(profileId: string = DEFAULT_PROFILE_ID): Promise<CandidateDossier | null> {
  try {
    const text = await fs.readFile(candidateDossierPathFor(profileId), "utf8");
    return parseDossierMarkdown(text);
  } catch {
    return null;
  }
}

export async function writeCandidateDossier(profileId: string, markdown: string): Promise<string> {
  const path = candidateDossierPathFor(profileId);
  await atomicWrite(path, markdown.endsWith("\n") ? markdown : `${markdown}\n`);
  return path;
}

/** Learned answers are written through the answer store: atomic, backed up, both files together. */
export { recordLearnedAnswer } from "./answer-store.js";
