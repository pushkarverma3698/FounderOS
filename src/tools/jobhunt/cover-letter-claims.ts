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

/**
 * The inverse rule (T-162): a clause with him as the subject (I, my, me) that names a skill is a claim, unless the
 * skill is denied, belongs to the posting or the company, or is something he is learning. A phrase list of
 * "I have experience with" can never be complete; a false positive costs one cut sentence, a false negative
 * sends a false claim.
 */
const FIRST_PERSON = /\b(?:I|my|me)\b/i;
/** From a negator to the end of the clause: "not Kubernetes", "never used it". */
const DENIED = /\b(?:not|never|no|haven['’]t|hasn['’]t|don['’]t|didn['’]t|without|lack|yet\s+to)\b[^,;]*/gi;
/** From a learning word to the end of the clause: "keen to pick up Kubernetes". */
const LEARNING = /\b(?:learn(?:s|ing)?|pick(?:ing)?\s+up|keen|eager|ramp(?:ing)?\s+up|get(?:ting)?\s+up\s+to\s+speed|new\s+to|studying)\b[^,;]*/gi;
/** "You need X, which I have": the relative clause makes it his claim again. */
const CLAIMED_AFTER = /\b(?:which|that)\s+I(?:['’]ve|\s+(?:have|do|know|use|had|did))\b/;
const CLAUSE_BREAK = /;\s*|,?\s+but\s+|,?\s+(?:and|while|whereas|yet)\s+(?=I\b|my\b)|\.\s+/;

function escapeRe(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** From the posting, the company or "you" to the next "I" or comma: that part is about them, not him. */
function attributed(companyName: string | undefined): RegExp {
  const name = (companyName ?? "").trim().replace(/^(?:the|de|het)\s+/i, "").split(/\s+/)[0] ?? "";
  const who = ["you", "your", "yours", "they", "their", "(?:the|this)\\s+(?:role|position|job|team|posting|vacancy|company)", ...(name.length >= 2 ? [escapeRe(name)] : [])];
  return new RegExp(`\\b(?:${who.join("|")})\\b[^,;]*?(?=\\sI\\b|\\smy\\b|[,;]|$)`, "gi");
}

/** The parts of the sentence where he speaks about himself and does not deny or only learn what they name. */
function claimedText(sentence: string, companyName: string | undefined): string {
  return sentence
    .split(CLAUSE_BREAK)
    .filter((c) => FIRST_PERSON.test(c))
    .map((c) => {
      const kept = CLAIMED_AFTER.test(c) && !DENIED.test(c) ? c : c.replace(attributed(companyName), " ");
      DENIED.lastIndex = 0;
      return kept.replace(DENIED, " ").replace(LEARNING, " ");
    })
    .join("; ");
}

/** Skills the candidate claims in this sentence that none of his own text states. */
export function unsupportedSkills(sentence: string, ctx: ClaimContext): string[] {
  const own = claimedText(sentence, ctx.companyName);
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
  /\bI(?:['’]ve|\s+have)?\s+(?:(?:long|always|closely|also)\s+)*(?:followed|been\s+following|admired|known(?:\s+(?:of|about))?|respected|been\s+(?:a\s+fan|impressed|inspired))\b|\b(?:long[- ]?time|devoted|big)\s+(?:admirer|follower|fan)\b|\b(?:admirer|follower|fan)\s+of\b/i;

/** "I have followed <company>'s work": an interest the candidate never stated, told to that company. */
export function claimsLongInterest(sentence: string, companyName = ""): boolean {
  const found = LONG_INTEREST.exec(sentence);
  if (!found) return false;
  const rest = sentence.slice(found.index + found[0].length);
  // Following the instructions in "your posting" is not an interest in the company.
  if (/\byour\s+(?!posting|job|vacancy|advert|instructions|application)/i.test(rest)) return true;
  const name = companyName.trim().replace(/^(?:the|de|het)\s+/i, "").split(/\s+/)[0] ?? "";
  if (name.length < 2) return false;
  // Whole word and same case ("ING" is not in "testing"), before or after the verb.
  return new RegExp(`(?<![\\p{L}\\d])${name.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?![\\p{L}\\d])`, "u").test(sentence);
}
