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
  /\bI(?:['’](?:ve|d\s+bring)|\s+(?:can\s+(?:write|build|run|use|deploy|design|develop|operate|maintain|configure|set\s+up)|bring|would\s+bring|deploy|write|develop|design|manage|maintain|operate|create|ship|automate|integrate|lead|teach|taught|configured|set\s+up|have|had|also|then|recently|currently|regularly|built|build|designed|design|developed|wrote|write|ran|run|led|used|use|worked|work|deployed|managed|maintained|created|implemented|shipped|automated|integrated|know|understand))\b|\bI(?:['’]m|\s+am)\s+(?:familiar|comfortable|experienced|proficient|skilled|fluent|confident)\b|\bmy\s+(?:\w+\s+){0,2}(?:experience|background|work|skills|expertise|knowledge)\b/i;
/** "Experience with X" names nobody: his when he is in the sentence, unless somebody asks for it. */
const BARE_EXPERIENCE = /\bexperience\s+(?:with|in)\b/i;
const FIRST_PERSON = /\b(?:I|my|me)\b/;
const ASKED_BEFORE = /\b(?:you|your|they|their|posting|role|position|job|team|vacancy|looking|seek\w*|is|are|(?:ask|want|need|require|list|mention|expect|value|prefer)(?:s|ed|ing)?)\b/i;
const ASKED_AFTER = /\b(?:is|are|was)\s+(?:\w+\s+)?(?:listed|required|requested|needed|asked|mentioned|a\s+(?:must|requirement|plus))\b/i;
/** "... but I have not used it": he is denying what the clause before it names. */
const DENIES_BEFORE = /\b(?:it|them|that|those|these|either)\b/i;
/** From here on the sentence is about the job again. */
const ABOUT_THE_JOB = /\b(?:your?|yours|the\s+(?:role|team|posting|position|job))\b/i;
const NEGATED = /\b(?:not|never|no|haven['’]t|don['’]t|without|lack)\b/i;

/** "You need X, which I have": the relative clause makes the whole sentence his claim. */
const CLAIMED_AFTER = /\bwhich\s+I(?:['’]ve|\s+(?:have|do|know|use))\b/i;

function ownStart(sentence: string): number {
  const own = OWN_CLAIM.exec(sentence)?.index ?? -1;
  const bare = BARE_EXPERIENCE.exec(sentence)?.index ?? -1;
  if (bare < 0 || (own >= 0 && own < bare) || !FIRST_PERSON.test(sentence)) return own;
  const asked = ASKED_BEFORE.test(sentence.slice(0, bare)) || ASKED_AFTER.test(sentence.slice(bare));
  return asked ? own : bare;
}

/** The clauses where he speaks about himself, without the ones that say he has NOT done it. */
function ownPart(sentence: string): string {
  if (CLAIMED_AFTER.test(sentence) && !NEGATED.test(sentence)) return sentence;
  const start = ownStart(sentence);
  if (start < 0) return "";
  const own = sentence.slice(start);
  const job = ABOUT_THE_JOB.exec(own);
  const span = job ? own.slice(0, job.index) : own;
  const clauses = span.split(/[;,]?\s+but\s+|;\s+/i);
  const denied = (clause: string | undefined): boolean => clause !== undefined && NEGATED.test(clause);
  return clauses.filter((c, i) => !denied(c) && !(denied(clauses[i + 1]) && DENIES_BEFORE.test(clauses[i + 1]!))).join("; ");
}

/** Skills the candidate claims in this sentence that none of his own text states. */
export function unsupportedSkills(sentence: string, ctx: ClaimContext): string[] {
  const own = ownPart(sentence);
  if (own === "") return [];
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
  const rest = sentence.slice(found.index + found[0].length);
  // Following the instructions in "your posting" is not an interest in the company.
  if (/\byour\s+(?!posting|job|vacancy|advert|instructions|application)/i.test(rest)) return true;
  const name = companyName.trim().replace(/^(?:the|de|het)\s+/i, "").split(/\s+/)[0] ?? "";
  if (name.length < 2) return false;
  // Whole word and same case: "ING" is not in "testing".
  return new RegExp(`(?<![\\p{L}\\d])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\d])`, "u").test(rest);
}
