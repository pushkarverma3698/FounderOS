/**
 * Is this rendered CV ready for an applicant tracking system and an AI screener? (pure)
 * =====================================================================================
 * Reads the text layer of the final PDF, which is all a parser or a screening model gets. The checks follow
 * Greenhouse's own list of parse failures (support article 200989175: file over 2.5 MB, spaces between letters,
 * unclear sections, contact details that cannot be read) plus the faults this pipeline has produced itself
 * (markdown left in the text, a displaced separator in a skills line).
 * It only reports. The record is stored in `ats_json`, so it holds counts and fixed phrases, never the
 * candidate's name, email, phone or links.
 */

import { extractSkillTerms } from "./skills.js";
import { skillsSectionLines, splitItems, splitSkillLabel } from "./cv-skill-line.js";

export const MAX_ATS_BYTES = 2_500_000;
const MAX_PAGES = 3;

export interface CvReadiness {
  readonly problems: readonly string[];
  readonly pages: number;
  readonly kb: number;
  /** Date ranges read back from the text, one per role or degree. */
  readonly dateRanges: number;
  /** Skills the posting asks for that were read back from the PDF text. */
  readonly skills: number;
}

const EMAIL_RE = /[\w.+-]+@[\w-]+(?:\.[\w-]+)+/;
const PHONE_RE = /(?:\+|\b00|\(?\b0)\d[\d\s().-]{6,}\d/;
const PROFILE_LINK_RE = /\b(?:linkedin\.com|github\.com)\/\S+/i;
const SECTIONS: readonly (readonly [string, RegExp])[] = [
  ["experience", /\b(?:experience|employment|work history|career history|werkervaring)\b/i],
  ["education", /\b(?:education|academic|qualifications?|degrees?|opleiding(?:en)?)\b/i],
  ["skills", /\b(?:skills|technologies|tech stack|competenc\w*|vaardigheden)\b/i],
];
const POINT = String.raw`(?:(?:[a-z]{3,9}\.?|\d{1,2})[\s/.]+)?(?:19|20)\d{2}`;
const DATE_RANGE_RE = new RegExp(String.raw`\b${POINT}\s*(?:[-–—]|to|until)\s*(?:${POINT}|present|now|current|today|heden)\b`, "gi");

export function checkReadiness(input: {
  readonly pdfText: string;
  readonly markdown: string;
  readonly bytes: number;
  readonly pages: number;
  /** Skills the posting asks for and the CV states. */
  readonly matched: readonly string[];
  readonly dictionaryName?: string;
}): CvReadiness {
  const { pdfText: text, markdown } = input;
  const problems: string[] = [];
  if (!EMAIL_RE.test(text)) problems.push("no email address in the text");
  if (!PHONE_RE.test(text)) problems.push("no phone number in the text");
  if (!PROFILE_LINK_RE.test(text)) problems.push("no LinkedIn or GitHub address in the text");
  // Only headings that came back from the PDF count: the markdown says which lines are headings, the text whether they survived.
  const flat = (s: string): string => s.toLowerCase().replace(/[*_`]/g, "").replace(/\s+/g, " ").trim();
  const readText = flat(text);
  const headings = markdown.split("\n").filter((l) => /^#{1,3}\s+\S/.test(l)).map((l) => flat(l.replace(/^#+/, "")))
    .filter((h) => readText.includes(h)).join("\n");
  for (const [name, re] of SECTIONS) if (!re.test(headings)) problems.push(`no ${name} section heading`);
  const dateRanges = (text.match(DATE_RANGE_RE) ?? []).length;
  if (dateRanges === 0) problems.push("no employment date ranges read");
  if (input.pages > MAX_PAGES) problems.push(`${input.pages} pages`);
  if (input.bytes > MAX_ATS_BYTES) problems.push("file over 2.5 MB");
  if (/(?:\b\p{L} ){5,}/u.test(text)) problems.push("spaces between letters");
  if (/\*\*|\]\(|<\/?[a-z]+[^>]*>|&(?:amp|lt|gt|nbsp);|\|\s*:?-{3,}/i.test(text)) problems.push("markup left in the text");
  if (/[\uFFFD\uE000-\uF8FF]/.test(text)) problems.push("unreadable characters");
  const garbled = skillsSectionLines(markdown).some(({ line }) =>
    splitItems(splitSkillLabel(line).rest).some((item) => /^\s*[—–|:]\s/.test(item)),
  );
  if (garbled) problems.push("separator out of place in a skills line");
  const read = new Set(extractSkillTerms(text, input.dictionaryName ?? "tech").map((s) => s.term));
  const skills = input.matched.filter((s) => read.has(s)).length;
  if (skills < input.matched.length) problems.push(`${input.matched.length - skills} matched skills not readable`);
  return { problems, pages: input.pages, kb: Math.round(input.bytes / 1024), dateRanges, skills };
}

/** Read a stored record back. Anything malformed is "no record". */
export function parseReadiness(v: unknown): CvReadiness | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const r = v as Record<string, unknown>;
  if (!Array.isArray(r["problems"])) return undefined;
  const num = (x: unknown): number => (typeof x === "number" ? x : 0);
  return {
    problems: r["problems"].filter((p): p is string => typeof p === "string"),
    pages: num(r["pages"]),
    kb: num(r["kb"]),
    dateRanges: num(r["dateRanges"]),
    skills: num(r["skills"]),
  };
}
