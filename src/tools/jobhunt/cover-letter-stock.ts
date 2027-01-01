/**
 * Stock cover letter wording (pure)
 * =================================
 * Of 15 letters written in December 2026, 14 opened "I am writing/applying" and 7 said the role "aligns"
 * (T-162). Recruiters read hundreds of these. Finding one earns the letter its one revision; it never costs
 * the letter, because a plain letter with one stock line is still better than none.
 */

import { readsWhole, removeSentences, splitSentences } from "./cover-letter-facts.js";
import type { SlopViolation } from "./slop-rules.js";

const STOCK: ReadonlyArray<readonly [string, RegExp]> = [
  ["Stock opener", /\bI(?:['’]m|\s+am)\s+(?:writing|applying|reaching out|excited|thrilled|eager)\b[^.!?\n]*/i],
  ["Stock fit claim", /\b(?:aligns?|aligned|resonates?|dovetails?)\s+(?:\w+\s+){0,2}with\b[^.!?\n]*/i],
  ["Stock interest", /\b(?:(?:immediately\s+)?caught my (?:attention|eye)|passionate about|proven track record|perfect fit|hit the ground running)\b/i],
  ["Skill list filler", /\bI(?:['’]m|\s+am)\s+(?:also\s+)?(?:familiar|comfortable)\s+(?:with|working|in|using)\b[^.!?\n]*/i],
  ["Talks about the CV", /\bmy (?:CV|resume|résumé) (?:shows|demonstrates|highlights)\b/i],
  ["Inflated verb", /\b(?:leverag(?:es|ed|ing)|utili[sz](?:es|ed|ing)|foster(?:s|ed|ing)|facilitat(?:es|ed|ing)|empower(?:s|ed|ing)|streamlin(?:es|ed|ing)|elevat(?:es|ed|ing)|delv(?:es|ed|ing)|spearhead(?:s|ed|ing)?|showcas(?:es|ed|ing|e)|harness(?:es|ed|ing)|embark(?:s|ed|ing)|supercharg(?:es|ed|ing)|seamless(?:ly)?)\b/i],
];

/** He is the subject, so "users love talking to the bot I built" stays. */
const STOCK_CLOSER =
  /(?:\bI(?:['’](?:d|m|ll))?\s+(?:(?:would|am|will|also|really|very|much|greatly)\s+)*(?:welcome|look(?:ing)?\s+forward\s+to|appreciate|love)|(?:^|[\n.!?,;])\s*(?:and\s+)?(?:looking\s+forward\s+to|would\s+(?:welcome|love|appreciate)))\b[^.!?\n]*\b(?:chance|opportunity|discuss\w*|hearing|speaking|talking)\b/i;

/** One entry per kind of stock wording, with the words that matched, for the revision request. */
export function findStock(letter: string): SlopViolation[] {
  const out = STOCK.flatMap(([rule, re]) => {
    const m = re.exec(letter);
    return m ? [{ rule, matchedText: m[0].slice(0, 90) }] : [];
  });
  const closer = STOCK_CLOSER.exec(letter);
  return closer ? [...out, { rule: "Stock closer", matchedText: closer[0].slice(0, 90) }] : out;
}

/** The letter without its stock closing sentences, when what is left still reads as a letter. */
export function cutStockClosers(letter: string): string {
  const closers = splitSentences(letter).filter((s) => STOCK_CLOSER.test(s));
  if (closers.length === 0) return letter;
  const cut = removeSentences(letter, closers);
  return readsWhole(cut) ? cut : letter;
}
