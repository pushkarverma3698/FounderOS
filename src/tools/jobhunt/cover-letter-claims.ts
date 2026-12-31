/**
 * What a letter claims for the candidate that nothing of his supports (pure, no model)
 * ===================================================================================
 * Real letters of December 2026: "agile ways of working" on a card that lists Agile as not in his CV, and
 * "I have followed Milence's work", which nobody ever said (T-162). A sentence about what the POSTING asks
 * for may name any skill; only the part where he speaks about himself is read here.
 */

import { extractSkillTerms, extractUnknownTerms } from "./skills.js";

export interface ClaimContext {
  /** Everything the candidate has stated: CV, founder context, dossier. */
  readonly sourceText: string;
  readonly postingText?: string;
  readonly companyName?: string;
  /** The profile's skill vocabulary: "tech" or "finance". */
  readonly dictionaryName?: string;
}

const OWN_CLAIM =
  /\bI(?:['’]ve|\s+(?:have|had|also|then|recently|currently|regularly|built|build|designed|design|developed|wrote|write|ran|run|led|used|use|worked|work|deployed|managed|maintained|created|implemented|shipped|automated|integrated|know|understand))\b|\bI(?:['’]m|\s+am)\s+(?:familiar|comfortable|experienced|proficient|skilled|fluent|confident)\b|\bmy\s+(?:\w+\s+){0,2}(?:experience|background|work|skills|expertise|knowledge)\b/i;
/** "Experience with X": his only when nobody else is the subject before it. */
const BARE_EXPERIENCE = /\bexperience\s+(?:with|in)\b/i;
const OTHER_SUBJECT = /\b(?:you|your|yours|they|their|(?:the|this|that|a)\s+(?:\w+\s+){0,2}(?:role|team|posting|position|job|candidate|company|vacancy|description|person|engineer))\b/i;
/** From here on the sentence is about the job again. */
const ABOUT_THE_JOB = /\b(?:your?|yours|the\s+(?:role|team|posting|position|job))\b/i;
const NEGATED = /\b(?:not|never|no|haven['’]t|don['’]t|without)\b/i;

function ownPart(sentence: string): string {
  const bare = BARE_EXPERIENCE.exec(sentence);
  const start = OWN_CLAIM.exec(sentence) ?? (bare && !OTHER_SUBJECT.test(sentence.slice(0, bare.index)) ? bare : null);
  if (!start) return "";
  const own = sentence.slice(start.index);
  const job = ABOUT_THE_JOB.exec(own);
  return job ? own.slice(0, job.index) : own;
}

/** Skills the candidate claims in this sentence that none of his own text states. */
export function unsupportedSkills(sentence: string, ctx: ClaimContext): string[] {
  const own = ownPart(sentence);
  if (own === "" || NEGATED.test(own)) return [];
  const dict = ctx.dictionaryName ?? "tech";
  const stated = new Set(extractSkillTerms(ctx.sourceText, dict).map((s) => s.term));
  const known = extractSkillTerms(own, dict).map((s) => s.term).filter((t) => !stated.has(t));
  // A name the dictionary lacks counts only when it was lifted from the posting ("ITSM").
  const lower = (text: string): string => text.toLowerCase();
  const posting = new Set(extractUnknownTerms(ctx.postingText ?? "", ctx.companyName, dict).map(lower));
  const source = new Set(lower(ctx.sourceText).split(/[^a-z0-9.+#]+/));
  const lifted = extractUnknownTerms(own, ctx.companyName, dict).filter((t) => posting.has(lower(t)) && !source.has(lower(t)));
  return [...known, ...lifted];
}

const LONG_INTEREST =
  /\bI(?:['’]ve|\s+have)?\s+(?:(?:long|always|closely|also)\s+)*(?:followed|been\s+following|admired|known(?:\s+(?:of|about))?|respected|been\s+(?:a\s+fan|impressed|inspired))\b/i;

/** "I have followed <company>'s work": an interest the candidate never stated, told to that company. */
export function claimsLongInterest(sentence: string, companyName = ""): boolean {
  const found = LONG_INTEREST.exec(sentence);
  if (!found) return false;
  const rest = sentence.slice(found.index + found[0].length).toLowerCase();
  const name = companyName.trim().toLowerCase().split(/\s+/)[0] ?? "";
  return /\byour\b/.test(rest) || (name.length > 1 && rest.includes(name));
}
