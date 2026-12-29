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
  "boston", "chicago", "denver", "los angeles", "manchester", "edinburgh", "warsaw", "prague", "vienna",
  "brussels", "hamburg", "oslo", "helsinki", "tel aviv", "tokyo", "bangkok", "vancouver", "montreal",
  "scotland", "wales", "luxembourg", "slovakia", "slovenia", "iceland", "malta", "cyprus", "russia",
  "belarus", "taiwan", "thailand", "hong kong", "saudi arabia", "qatar", "kuwait", "bahrain", "oman",
  "lebanon", "morocco", "tunisia", "ghana", "peru", "ecuador", "uruguay", "costa rica", "panama",
  "nepal", "afghanistan", "albania", "algeria", "angola", "armenia", "azerbaijan", "kazakhstan",
  "myanmar", "cambodia",
];
const FOREIGN_ABBR = /\b(?:USA|US|U\.S\.A?\.?|UK)\b/;
/** Words that may follow a place and still mean the place ("London Office", "New York City"). */
const PLACE_TAIL = new Set(["City", "Area", "Office", "Metro", "Region", "Hub", "HQ", "Bay", "Based", "Remote", "Hybrid", "Onsite"]);
const FOREIGN_THEN_WORD = new RegExp(
  `\\b(?:${FOREIGN.map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|")})\\s+([A-Za-z][\\w&-]*)`,
  "gi",
);
/** A place word that starts a capitalised name ("Boston Consulting Group") names a company, not the role's place. */
function withoutCompanyNames(title: string): string {
  return title.replace(FOREIGN_THEN_WORD, (m, next: string) =>
    /^[A-Z]/.test(next) && !PLACE_TAIL.has(next) && !mentionsAny(next, FOREIGN) ? " " : m);
}

/** A region that contains the Netherlands: a title naming it cannot rule the role out. */
const NL_REGION = /\bEU\b|\b(?:emea|europe|european|benelux)\b/i;
/** Wording that spreads a role past one place; the whole-ad read stands down on it. */
const SPREAD = /\b(?:remote|anywhere|worldwide|global(?:ly)?|distributed|emea|apac|apj|apjc|europe|european)\b/i;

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
 * Re-read a multi-segment location string that `countryFromLocation` left `unknown`
 * (e.g. a 6+ segment Workday address with building/SEZ tokens or a merged detail
 * location). Returns a target country only when no foreign place appears anywhere
 * in it and the segments name exactly one target market.
 */
function countryFromUnknownLocation(location: string, profile: JobSearchProfile): PostingCountry | null {
  const trimmed = location.trim();
  if (trimmed.length === 0) return null;
  const segs = trimmed.split(/[,;|]/).map((p) => p.trim()).filter(Boolean);
  if (segs.length < 2) return null;
  if (mentionsAny(trimmed, FOREIGN) || FOREIGN_ABBR.test(trimmed)) return null;
  const targetCodes = new Set(profile.targetCountries.map((c) => c.code));
  const targets = new Set<string>();
  for (const seg of segs) {
    const c = countryFromLocation(seg, profile);
    if (targetCodes.has(c)) targets.add(c);
  }
  return targets.size === 1 ? ([...targets][0] as string) : null;
}

/**
 * The country of a posting whose location string did not decide it, or
 * `unknown` when the text does not either. Never returns a market the profile
 * does not target; `other` means "named a place, neither market".
 */
export function inferCountry(input: InferInput): PostingCountry {
  const { profile } = input;
  const loc = input.location ?? "";
  const own = countryFromLocation(loc, profile);
  if (own !== "unknown") return own;
  const fromLoc = countryFromUnknownLocation(loc, profile);
  if (fromLoc !== null) return fromLoc;

  const body = plainText(input.description);
  const bodyScan = scan(body, profile);
  // An ad that spreads the role (remote, a region) names its HQ city, not the job's.
  const spread = SPREAD.test(`${input.title} ${body}`);
  // 1. The title speaks for the ROLE, so it may say "other" ("- Canada"). The body
  //    may not: a foreign country there is an office list or a US-only residency
  //    line, which the remote-scope gate words better than "not a Dutch role".
  //    A target market from the title stands only if the body names no foreign
  //    place ("APJC - India Market", body "based in Singapore" stays unknown).
  const fromTitle = decide(scan(withoutCompanyNames(input.title), profile));
  // A title that opens the role to a region holding NL ("EU/UK remote") is not "other".
  if (fromTitle === "other") return NL_REGION.test(input.title) ? "unknown" : fromTitle;
  if (fromTitle !== null) return bodyScan.foreign ? "unknown" : fromTitle;
  if (spread) return "unknown";
  // 2. An explicitly labelled location line, for a target market only. A label that
  //    names no target ("Location: Boston, MA") ends the search: the ad has said where.
  const pieces = labelled(body);
  for (const piece of pieces) {
    const s = scan(piece, profile);
    if (s.targets.size === 1 && !s.foreign) return [...s.targets][0] as string;
  }
  if (pieces.length > 0) return "unknown";
  // 3. The whole ad, but only for a target market and only if it names nothing else.
  const whole = scan(`${input.title} ${body}`, profile);
  if (whole.targets.size === 1 && !whole.foreign) return [...whole.targets][0] as string;
  // Board `markets` are deliberately NOT a fallback. They record where a board was
  // sourced from, not where its postings are: measured on 285 prod unknowns, the
  // NL/IN-tagged boards were Canonical (EMEA), GitLab (Remote), Stripe, Cloudflare,
  // Mozilla. Reading them as a country put a global remote role into India.
  return "unknown";
}
