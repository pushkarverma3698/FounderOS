/**
 * FounderOS — a second look at a posting whose location field named no place
 * ==========================================================================
 * T-50. 302 of 1,761 rows in 30 days had country `unknown`, each flagged or
 * rejected on "the posting never says where the work is based". Many of those
 * ads do say: the title ends "- Canada", the body says "Location: Amsterdam",
 * or the board is a Dutch one whose every posting is Dutch.
 *
 * Deterministic only: no model, no network. The rule that keeps it honest is the
 * same one `country.ts` states: `unknown` asks and a wrong answer asserts. So a
 * country is inferred only when the text names exactly one place and no other
 * country anywhere; two countries in one ad (an office list, a "work from NL or
 * IN" line) stay `unknown`. The registry's board `markets` are not
 * used: they say where a board was sourced, not where its jobs are.
 */

import { countryFromLocation, mentionsAny, type PostingCountry } from "./country.js";
import type { JobSearchProfile } from "./profile-config.js";

const NL_MAJOR = ["netherlands", "the netherlands", "nederland", "amsterdam", "rotterdam", "utrecht", "eindhoven", "the hague", "den haag"];
const IN_MAJOR = [
  "india", "bengaluru", "bangalore", "hyderabad", "pune", "mumbai", "chennai",
  "new delhi", "delhi", "noida", "gurgaon", "gurugram", "kolkata",
];

/** Countries (and a few hub cities) that are neither market. Names only: "us" is a pronoun, so only USA/UK are read, case-sensitively. */
const FOREIGN = [
  "united states", "united kingdom", "canada", "germany", "france", "spain", "italy", "portugal",
  "ireland", "poland", "romania", "bulgaria", "sweden", "norway", "denmark", "finland", "belgium",
  "switzerland", "austria", "czech republic", "czechia", "hungary", "greece", "turkey", "israel",
  "australia", "new zealand", "singapore", "japan", "china", "south korea", "brazil", "argentina",
  "mexico", "colombia", "chile", "south africa", "nigeria", "kenya", "egypt", "philippines",
  "indonesia", "vietnam", "malaysia", "pakistan", "bangladesh", "sri lanka", "ukraine", "estonia",
  "lithuania", "latvia", "serbia", "croatia", "dubai", "united arab emirates",
  "london", "berlin", "paris", "dublin", "madrid", "barcelona", "munich", "san francisco",
  "new york", "seattle", "austin", "toronto", "sydney", "stockholm", "copenhagen", "zurich", "lisbon",
];
const FOREIGN_ABBR = /\b(?:USA|U\.S\.A?\.?|UK)\b/;
/** Wording that spreads a role past one place; the whole-ad read stands down on it. */
const SPREAD = /\b(?:remote|anywhere|worldwide|global(?:ly)?|distributed|emea|apac|europe|european)\b/i;

/** Entity-decode and strip tags: feeds ship descriptions as escaped HTML. */
export function plainText(raw: string): string {
  return raw
    .replace(/&lt;/gi, "<").replace(/&gt;/gi, ">").replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'").replace(/&nbsp;/gi, " ").replace(/&amp;/gi, "&")
    .replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

interface Scan {
  readonly targets: Set<string>;
  readonly foreign: boolean;
}

function scan(text: string, profile: JobSearchProfile): Scan {
  const targets = new Set<string>();
  const codes = new Set(profile.targetCountries.map((c) => c.code));
  if (codes.has("NL") && mentionsAny(text, NL_MAJOR)) targets.add("NL");
  if (codes.has("IN") && mentionsAny(text, IN_MAJOR)) targets.add("IN");
  for (const c of profile.targetCountries) {
    if (c.code !== "NL" && c.code !== "IN" && mentionsAny(text, c.names)) targets.add(c.code);
  }
  return { targets, foreign: mentionsAny(text, FOREIGN) || FOREIGN_ABBR.test(text) };
}

/** Text after an explicit location label ("Location: ...", "based in ...", "(UK-based)"). */
function labelled(text: string): string[] {
  const out: string[] = [];
  const re = /(?:\blocations?\b\s*[:\-–]|\bbased in\b|\blocated in\b|\bwork location\b\s*[:\-–]?)\s*([^.;|\n]{2,70})/gi;
  for (let m = re.exec(text); m !== null; m = re.exec(text)) if (m[1]) out.push(m[1]);
  for (const m of text.matchAll(/\(([A-Za-z .]{2,20})[- ]based\)/g)) if (m[1]) out.push(m[1]);
  return out;
}

function decide(s: Scan): PostingCountry | null {
  if (s.targets.size === 1 && !s.foreign) return [...s.targets][0] as string;
  if (s.targets.size === 0 && s.foreign) return "other";
  return null;
}

export interface InferInput {
  readonly title: string;
  readonly description: string;
  readonly location?: string;
  readonly profile: JobSearchProfile;
}

/**
 * The country of a posting whose location string did not decide it, or
 * `unknown` when the text does not either. Never returns a market the profile
 * does not target; `other` means "named a place, neither market".
 */
export function inferCountry(input: InferInput): PostingCountry {
  const { profile } = input;
  const own = countryFromLocation(input.location ?? "", profile);
  if (own !== "unknown") return own;

  const body = plainText(input.description);
  // 1. The title speaks for the ROLE, so it may say "other" ("- Canada"). The body
  //    may not: a foreign country there is an office list or a US-only residency
  //    line, which the remote-scope gate words better than "not a Dutch role".
  const fromTitle = decide(scan(input.title, profile));
  if (fromTitle !== null) return fromTitle;
  // 2. An explicitly labelled location line, for a target market only.
  for (const piece of labelled(body)) {
    const s = scan(piece, profile);
    if (s.targets.size === 1 && !s.foreign) return [...s.targets][0] as string;
  }
  // 3. The whole ad, but only for a target market, only if it names nothing else, and
  //    never on a remote or region-wide ad: there a lone "Amsterdam" is the HQ, not the job.
  const whole = scan(`${input.title} ${body}`, profile);
  if (whole.targets.size === 1 && !whole.foreign && !SPREAD.test(`${input.title} ${body}`)) return [...whole.targets][0] as string;
  // Board `markets` are deliberately NOT a fallback. They record where a board was
  // sourced from, not where its postings are: measured on 285 prod unknowns, the
  // NL/IN-tagged boards were Canonical (EMEA), GitLab (Remote), Stripe, Cloudflare,
  // Mozilla. Reading them as a country put a global remote role into India.
  return "unknown";
}
