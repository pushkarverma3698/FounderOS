/**
 * FounderOS — split a stored education answer into the fields forms ask separately (T-165)
 * =========================================================================================
 * The profile holds one combined `answers.highest_degree` ("B.Tech in Computer Science, Example Institute, 2019",
 * question bank q29). Greenhouse-style forms ask Degree, Discipline, School and End date year apart. This parses
 * the stored text; a part the text does not hold stays undefined and the field stays a question. Nothing is
 * invented and no model is involved (ADR-018 amendment 2026-11-15, rule 3).
 *
 * PURE (STANDARDS.md section 2).
 */

import type { ApplyProfile } from "./apply-profile.js";
import type { CandidateDossier } from "./candidate-dossier.js";

/** Same normal form as `normalizeQuestionKey` (candidate-dossier.ts), kept local so this module imports nothing at run time. */
const norm = (raw: string): string => raw.toLowerCase().replace(/[^a-z0-9\s]/g, " ").replace(/\s+/g, " ").trim();

export interface EducationParts {
  readonly degree?: string;
  readonly discipline?: string;
  readonly school?: string;
  readonly year?: string;
}

export type DegreeLevel = "associate" | "bachelor" | "master" | "doctorate" | "diploma";

/** Listed synonyms per level, matched on the normalised text (so "B.Sc." is "b sc"). */
const LEVEL_SYNONYMS: ReadonlyArray<readonly [DegreeLevel, RegExp]> = [
  ["bachelor", /^(?:bachelors?|bachelor s|b ?tech|b ?sc|b ?e|b ?a|b ?eng|bca|bba|b ?com|btech|bsc|ba|be|beng|bcom)\b/],
  ["master", /^(?:masters?|master s|m ?tech|m ?sc|m ?e|m ?a|m ?eng|mba|mca|mtech|msc|ma|meng|mphil)\b/],
  ["doctorate", /^(?:ph ?d|phd|doctorate|doctoral|doctor)\b/],
  ["associate", /^(?:associates?|associate s|a ?a|a ?s)\b/],
  ["diploma", /^(?:diploma|certificate)\b/],
];

/** The level a degree name belongs to, or null when it is not a listed synonym. */
export function degreeLevelOf(text: string): DegreeLevel | null {
  const n = norm(text);
  return LEVEL_SYNONYMS.find(([, re]) => re.test(n))?.[0] ?? null;
}

const SCHOOL_WORD = /\b(?:universit\w*|college|institute|institution|school|academy|iit|nit|iiit|polytechnic|hogeschool|universiteit)\b/i;
const Y = "(?:19[5-9]\\d|20[0-4]\\d)";
const YEAR_RANGE = new RegExp(`\\b(${Y})\\s*(?:-|–|—|to)\\s*(${Y})\\b`, "i");
const YEAR_ANY = new RegExp(`\\b${Y}\\b`, "g");
/** Long form: "Bachelor of Science (BSc) in X": the degree runs to the first " in ", comma or bracket. */
const LONG_DEGREE = /^((?:bachelor|master)(?:'?s)?(?: degree)?(?: of [^,(]*?)?)(?:\s*\([^)]*\))?(?:\s+(?:in|-|–|:)\s+(.*))?$/i;
/** Short form: "B.Tech in X", "MSc X". */
const SHORT_DEGREE =
  /^(b\.?\s?tech|m\.?\s?tech|b\.?\s?sc\.?|m\.?\s?sc\.?|b\.?\s?e\.?|m\.?\s?e\.?|b\.?\s?a\.?|m\.?\s?a\.?|b\.?\s?eng\.?|m\.?\s?eng\.?|bca|mca|bba|mba|b\.?\s?com\.?|ph\.?\s?d\.?|doctorate|associate(?:'?s)?(?: degree)?|diploma)(?=$|[\s,.:;(-])\s*(?:\([^)]*\)\s*)?(?:(?:in|of|-|–|:)\s+)?(.*)$/i;

/** The graduation year: the end of a range, else the only year named. Several unrelated years: none. */
function yearOf(text: string): { readonly year?: string; readonly rest: string } {
  const range = YEAR_RANGE.exec(text);
  if (range) return { year: range[2]!, rest: text.replace(range[0], " ") };
  const years = [...new Set(text.match(YEAR_ANY) ?? [])];
  const rest = text.replace(YEAR_ANY, " ");
  return years.length === 1 ? { year: years[0]!, rest } : { rest };
}

const tidy = (t: string): string => t.replace(/\(\s*\)/g, " ").replace(/\s+/g, " ").replace(/^[\s,;:–—-]+|[\s,;:–—-]+$/g, "");

/** Parse a combined education answer. Unrecognised text returns `{}`; a part the text lacks is left out. */
export function parseHighestDegree(text: string | undefined): EducationParts {
  if (!text?.trim()) return {};
  const { year, rest } = yearOf(text);
  const parts = rest.split(/[,;|\n]|\s[-–—]\s/).map(tidy).filter(Boolean);
  let degree: string | undefined;
  let discipline: string | undefined;
  let school: string | undefined;
  for (const part of parts) {
    if (!degree) {
      const m = LONG_DEGREE.exec(part) ?? SHORT_DEGREE.exec(part);
      if (m) {
        degree = tidy(m[1]!).replace(/\.$/, "");
        const d = tidy(m[2] ?? "");
        if (d && !SCHOOL_WORD.test(d)) discipline = d;
        continue;
      }
    }
    if (!school && SCHOOL_WORD.test(part)) school = part;
  }
  return {
    ...(degree ? { degree } : {}),
    ...(discipline ? { discipline } : {}),
    ...(school ? { school } : {}),
    ...(year ? { year } : {}),
  };
}

/** Pick the option for a degree: the exact option, else the one option of the same level. Null when unsure. */
export function pickDegreeOption(degree: string, options: readonly string[]): string | null {
  const exactHits = options.filter((o) => norm(o) === norm(degree));
  if (exactHits.length === 1) return exactHits[0]!;
  const level = degreeLevelOf(degree);
  if (!level) return null;
  const real = options.filter((o) => o.trim() && !/^(?:select\b|please select|choose\b|--|none\b|n\/a$)/i.test(o.trim()));
  const same = real.filter((o) => degreeLevelOf(o) === level);
  return same.length === 1 ? same[0]! : null;
}

/** "QA Engineer at Sample Corp" → the employer. Null when the answer is not in that shape. */
export function employerFromTitleAnswer(text: string | undefined): string | null {
  const m = /^(.+?)\s+(?:at|@)\s+(.+)$/i.exec(text?.trim() ?? "");
  return m ? m[2]!.trim() : null;
}

/** One question-to-stored-value rule, consumed by `lookupLearnedAnswer` (candidate-dossier.ts). */
export interface SemanticRule {
  readonly name: string;
  readonly phrases: readonly string[];
  /** Phrases that veto the rule ("current base salary" is not the salary expectation). */
  readonly excludes?: readonly string[];
  /** Whole labels (normalised) that ask for this and nothing else: "degree" never matches "do you hold a degree in …". */
  readonly exact?: readonly string[];
  /** Choose among a closed option list; defaults to `matchChoiceOption`. */
  readonly pick?: (value: string, options: readonly string[]) => string | null;
  readonly resolve: (profile: ApplyProfile, dossier: CandidateDossier | undefined, question: string) => string | undefined;
}

/** The one combined education answer: profile first, then the dossier. */
export const storedDegree = (p: ApplyProfile, d: CandidateDossier | undefined): string | undefined =>
  p.answers?.highest_degree ?? d?.facts["highest degree"] ?? d?.facts["education"];

/** Plain profile fields forms ask on their own line (T-165). Values come only from the profile or dossier. */
export const PROFILE_FIELD_RULES: readonly SemanticRule[] = [
  { name: "degree", phrases: [], exact: ["degree", "degree type", "degree level", "level of study"], pick: pickDegreeOption, resolve: (p, d) => parseHighestDegree(storedDegree(p, d)).degree },
  { name: "discipline", phrases: [], exact: ["discipline", "field of study", "area of study", "major", "studierichting"], resolve: (p, d) => parseHighestDegree(storedDegree(p, d)).discipline },
  {
    name: "graduationYear", phrases: [],
    exact: ["end date year", "end year", "graduation year", "year of graduation", "graduation date year", "year graduated"],
    resolve: (p, d) => parseHighestDegree(storedDegree(p, d)).year,
  },
  { name: "preferredName", phrases: [], exact: ["preferred name", "preferred first name", "preferred name nickname", "nickname"], resolve: (p) => p.first_name.trim() || undefined },
  { name: "nationality", phrases: [], exact: ["nationality", "nationaliteit"], resolve: (p, d) => d?.facts["nationality"] ?? p.answers?.fact_sheet?.["nationality"] },
];
