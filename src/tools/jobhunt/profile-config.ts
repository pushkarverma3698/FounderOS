/**
 * FounderOS — Job Search Profile Config
 * =====================================
 * Structured configuration for candidate profiles. Decouples hardcoded candidate
 * traits (Pushkar / Tech / NL HSM) into reusable, pluggable profiles.
 */

import { z } from "zod";

import { INDIA_MARKET } from "./profiles/markets.js";

export const ProfileTrackSchema = z.object({
  id: z.string(),
  name: z.string(),
  titles: z.array(z.string()),
  classifyTerms: z.array(z.string()).default([]),
  cvPath: z.string().optional(),
});

export const CountryConfigSchema = z.object({
  code: z.string(), // ISO alpha-2 e.g. "NL", "IN", "DE"
  names: z.array(z.string()), // e.g. ["netherlands", "nederland", "holland"]
  cities: z.array(z.string()), // e.g. ["amsterdam", "rotterdam", ...]
  atsLocations: z.array(z.string()).default([]), // Location search string for ATS queries
});

export const JobSearchProfileSchema = z.object({
  id: z.string(), // e.g. "pushkar-nl-tech", "wife-nl-finance"
  tenantId: z.string().default("turicks"),
  candidateName: z.string(),
  dob: z.date(),
  portfolioUrl: z.string().optional(),
  
  // Experience & seniority
  experienceYears: z.number(),
  maxYearsDemanded: z.number(),
  maxYearsStretch: z.number(),

  /**
   * The highest TITLE level that is a plain pass, and the highest that is a
   * stretch. Values are `TITLE_LEVEL` numbers from level.ts.
   *
   * Two fields rather than one, mirroring `maxYearsDemanded`/`maxYearsStretch`
   * exactly, because the two candidates need different answers to the SAME
   * title: "Senior Reporting Analyst" is routine for a 3.5-year engineer and a
   * real stretch for a 2.4-year analyst. A single hardcoded ladder would be
   * wrong for one of them, silently.
   *
   * Defaulted to SENIOR/SENIOR so a profile that says nothing gets the
   * conservative-but-not-restrictive behaviour: senior passes, staff and above
   * reject. Typed as `number` rather than `TitleLevel` only to keep
   * level.ts → profile-config.ts a one-way import.
   */
  maxTitlePass: z.number().default(4),
  maxTitleStretch: z.number().default(4),

  /**
   * The permit bases this candidate actually holds, strongest-commitment first.
   *
   * A DECLARED FACT about a person — never inferred. There is deliberately no
   * `visaRequiresSponsor` boolean beside it: whether the IND recognised-sponsor
   * register applies is a property of the BASIS (see `gateProfile` in
   * permit-routes.ts), not of the candidate. A profile-level flag was tried and
   * removed on 2026-09-04 because nothing read it while the review that shipped
   * it claimed it gated the register lookup.
   *
   * Values must be `PermitBasis` strings; typed as `string` here only to keep
   * permit-routes.ts → profile-config.ts a one-way import. Unknown values are
   * rejected by `basesForPosting`, which falls back to the strictest gates.
   */
  permitBases: z.array(z.string()).nonempty(),

  /**
   * How far back the brief will look for this candidate, in hours.
   *
   * Absent = the global `APPLY_QUEUE_MAX_AGE_HOURS` (24). Set it where the lane's
   * supply rate makes 24 hours the wrong question — see `queueWindowFor`.
   */
  applyQueueMaxAgeHours: z.number().optional(),

  /**
   * The last day the IND *verlaagd salariscriterium* applies to this candidate.
   *
   * A DATE, not a flag. The reduced criterion (€3,122/month against €4,357) is
   * available for three years after a Dutch orientation year or qualifying
   * degree — it is time-boxed by law. It was selected from
   * `permitBases.includes("zoekjaar")` until 2026-09-08, which is permanent by
   * construction and therefore could never expire, in the silent-permissive
   * direction: roles cleared below the lawful floor with nothing said.
   *
   * ABSENT MEANS THE STANDARD BAND. This asserts a fact about a person's recent
   * history, so it needs a date to be claimed at all.
   */
  reducedCriterionUntil: z.date().optional(),

  // Salary criteria. The BINDING figures live in criteria.ts (the dated IND
  // table); these are display copies for prompt text and must match it.
  under30MonthlyEurFloor: z.number().optional(),
  over30MonthlyEurFloor: z.number().optional(),
  minInrLpaFloor: z.number().optional(),

  // Location & Countries
  targetCountries: z.array(CountryConfigSchema),
  
  // Tracks & Keywords
  tracks: z.record(z.string(), ProfileTrackSchema),
  trackPriority: z.array(z.string()),

  /**
   * Whole-word phrases that make a title unclassifiable for this candidate, whatever else
   * it matches: `classifyTrack` returns null, so the free lane drops it as off-track (counted
   * in the funnel). For roles that carry one of her finance phrases and are still not hers —
   * a working-student job, a title written in a language she does not work in.
   *
   * Must be declared HERE, not just on the profile literal: `registerProfile` stores the
   * schema-parsed copy, and Zod drops keys it does not know.
   */
  rejectTitleTerms: z.array(z.string()).optional(),
  
  // Skills & Vocabulary
  skillsDictionaryName: z.string().default("tech"), // "tech" | "finance"
  
  // Base CV — optional: every read site (brief-cv.ts, gaps.ts, tailor-cv.ts)
  // already treats an absent value as "fall back to PERSONAL_CV_PATH/_DIR",
  // which is the correct behavior for a profile with no candidate-specific CV.
  baseCvPath: z.string().optional(),
  
  // Delivery/Reporting
  sheetId: z.string().optional(),
  telegramChatId: z.string().optional(),
});

export type JobSearchProfile = z.infer<typeof JobSearchProfileSchema>;
export type ProfileTrack = z.infer<typeof ProfileTrackSchema>;
export type CountryConfig = z.infer<typeof CountryConfigSchema>;

/** Built-in profile for Pushkar Verma (Tech / NL + IN) */
export const PUSHKAR_PROFILE: JobSearchProfile = {
  id: "pushkar-nl-tech",
  tenantId: "turicks",
  candidateName: "Pushkar Verma",
  dob: new Date("1998-06-03T00:00:00Z"),
  portfolioUrl: "https://github.com/pushkarverma3698/FounderOS",
  
  experienceYears: 3.5,
  maxYearsDemanded: 4,
  maxYearsStretch: 6,

  // Senior is silent, staff and above reject. At 3.5 years a "Senior Engineer"
  // is a role he wins routinely — measured on the live brief, senior-titled rows
  // are 31% of his actionable queue and cutting them would halve his supply for
  // no gain. Staff/Principal/Lead/Architect/Manager is where the seat stops
  // being one a strong mid-level application can win.
  maxTitlePass: 4,
  maxTitleStretch: 4,

  permitBases: ["hsm", "partner-permit", "remote-contract", "india-local"],

  under30MonthlyEurFloor: 4357,
  over30MonthlyEurFloor: 5942,
  minInrLpaFloor: 15,

  targetCountries: [
    {
      code: "NL",
      names: ["netherlands", "the netherlands", "nederland", "holland"],
      cities: [
        "amsterdam", "rotterdam", "utrecht", "eindhoven", "den haag", "the hague",
        "groningen", "tilburg", "almere", "breda", "nijmegen", "haarlem", "arnhem",
        "amersfoort", "delft", "leiden", "zwolle", "maastricht", "hilversum", "schiphol",
        "hoofddorp", "amstelveen", "diemen", "zaandam", "purmerend", "hoorn", "alkmaar",
        "lelystad", "apeldoorn", "deventer", "enschede", "hengelo", "zutphen", "doetinchem",
        "harderwijk", "leeuwarden", "drachten", "sneek", "heerenveen", "assen", "emmen",
        "meppel", "hoogeveen", "zoetermeer", "rijswijk", "delfgauw", "wassenaar", "katwijk",
        "noordwijk", "dordrecht", "gouda", "schiedam", "vlaardingen", "barendrecht",
        "gorinchem", "nieuwegein", "houten", "woerden", "veenendaal", "wageningen",
        "zeist", "soest", "den bosch", "'s-hertogenbosch", "hertogenbosch", "helmond",
        "veldhoven", "oosterhout", "roosendaal", "bergen op zoom", "venlo", "roermond",
        "sittard", "heerlen", "waalwijk", "tiel", "noord-brabant", "north brabant",
        "gelderland", "overijssel", "friesland", "drenthe", "flevoland",
      ],
      atsLocations: ["Netherlands"],
    },
    // Moved to profiles/markets.ts on 2026-09-08, unchanged, when a second
    // profile started targeting the same market — see that file for why a
    // country definition is not a property of the candidate.
    INDIA_MARKET,
  ],

  tracks: {
    ai: {
      id: "ai",
      name: "AI Engineer",
      titles: ["AI Engineer:*", "AI Developer:*", "Machine Learning Engineer:*", "LLM Engineer:*", "MLOps Engineer:*", "GenAI:*"],
      classifyTerms: ["ai engineer", "ml engineer", "machine learning engineer", "llm engineer", "genai", "prompt engineer", "ai developer",
        // T-134: the two families the LinkedIn digest matched that this list missed. classifyTerms only,
        // never `titles`: titles feed the paid sweep queries and no new billed query is added. Bare
        // "automation engineer" is NOT a term: test, QA and industrial automation seats carry it.
        "solutions engineer", "solution engineer", "ai automation engineer", "workflow automation engineer"],
    },
    // Added for T-7. Pass 1 of classifyTrack reads this entry, so these titles stop
    // falling through to the backend generic fallback. Its CV is
    // PERSONAL_CV_DIR/fde/cv.md; until that file exists cvPathsForTrack falls back
    // to the master CV (never to another track's CV).
    fde: {
      id: "fde",
      name: "Forward Deployed Engineer",
      titles: [], // no paid sweep query: a new billed actor run per pool is the founder's call
      classifyTerms: ["forward deployed engineer", "forward deployed architect", "forward deployed software engineer", "forward-deployed engineer", "fde"],
    },
    fullstack: {
      id: "fullstack",
      name: "Full Stack Engineer",
      titles: ["Full Stack:*", "Full-Stack:*", "Fullstack:*", "Founding Engineer:*", "Product Engineer:*"],
      classifyTerms: ["full stack", "fullstack", "full-stack", "founding engineer", "product engineer"],
    },
    backend: {
      id: "backend",
      name: "Backend Engineer",
      titles: ["Backend Engineer:*", "Back End Engineer:*", "Backend Developer:*", "Software Engineer:*", "Software Developer:*", "Platform Engineer:*", "Data Engineer:*", "Node.js Developer:*"],
      classifyTerms: ["backend engineer", "backend developer", "platform engineer", "data engineer", "node.js developer"],
    },
    frontend: {
      id: "frontend",
      name: "Frontend Engineer",
      titles: ["Frontend Engineer:*", "Front End Engineer:*", "Frontend Developer:*", "Front End Developer:*", "Front-End Developer:*", "React Developer:*", "React Engineer:*", "UI Engineer:*"],
      classifyTerms: ["frontend engineer", "frontend developer", "react developer", "react engineer", "ui engineer"],
    },
  },

  trackPriority: ["ai", "fde", "fullstack", "backend", "frontend"],
  skillsDictionaryName: "tech",
};

import { WIFE_FINANCE_PROFILE } from "./profiles/wife-nl-finance.js";

/**
 * The profile every unqualified call resolves to.
 *
 * Named rather than implicit on purpose. Callers that mean "Pushkar" now say so,
 * and a caller that forgot to pass a profile is indistinguishable from one that
 * meant the default — which is exactly how the first pass at this shipped seven
 * DB helpers whose "default" was *no filter at all*, spanning every profile.
 */
export const DEFAULT_PROFILE_ID = "pushkar-nl-tech";

/** Registry of active profiles. */
const PROFILES: Record<string, JobSearchProfile> = {};

/**
 * Validate and register a profile.
 *
 * Parsed against the schema rather than merely typed by it. A `JobSearchProfile`
 * annotation is erased at runtime, so before this the Zod schema described the
 * shape without ever checking it — a profile with an empty `permitBases` or a
 * `trackPriority` naming a track it does not define would have been caught only
 * by whatever crashed first, screening runs later.
 */
export function registerProfile(profile: JobSearchProfile): JobSearchProfile {
  const parsed = JobSearchProfileSchema.parse(profile);
  for (const trackId of parsed.trackPriority) {
    if (!parsed.tracks[trackId]) {
      throw new Error(
        `Profile "${parsed.id}" lists "${trackId}" in trackPriority but defines no such track. ` +
          `A brief built from it would read a CV for a track that does not exist and score every row 0.`,
      );
    }
  }
  PROFILES[parsed.id] = parsed;
  return parsed;
}

registerProfile(PUSHKAR_PROFILE);
registerProfile(WIFE_FINANCE_PROFILE);

export function getProfile(id: string = DEFAULT_PROFILE_ID): JobSearchProfile {
  const profile = PROFILES[id];
  if (!profile) {
    throw new Error(
      `JobSearchProfile not found for id: "${id}". Registered profiles: ${Object.keys(PROFILES).join(", ")}`,
    );
  }
  return profile;
}

/**
 * Every registered profile.
 *
 * This is what the sweeps iterate. A profile that is registered but never swept
 * produces nothing, which is indistinguishable from an empty market — so adding
 * a profile here is what puts it into production, and there is no second switch.
 */
export function listProfiles(): JobSearchProfile[] {
  return Object.values(PROFILES);
}

/**
 * Resolve free text (as an LLM or a founder would type it) to a registered
 * profile id — the id itself, any dash-separated segment of it, or the
 * candidate's first name, case-insensitively. Returns null on no match or on
 * an alias two profiles would both claim, so a caller must treat null as
 * "ask, don't guess" rather than fall through to a default.
 */
export function resolveProfileToken(token: string): string | null {
  const normalized = token.trim().toLowerCase();
  if (!normalized) return null;
  const index = new Map<string, string | null>();
  for (const profile of listProfiles()) {
    const first = profile.candidateName.trim().split(/\s+/)[0] ?? "";
    const aliases = [profile.id, ...profile.id.split("-"), first]
      .map((a) => a.toLowerCase())
      .filter((a) => a.length > 1);
    for (const alias of aliases) {
      index.set(alias, index.has(alias) && index.get(alias) !== profile.id ? null : profile.id);
    }
  }
  return index.get(normalized) ?? null;
}

/**
 * The word that points a job command at this candidate, as the commands accept it (`/draft tashi 3`).
 * Empty for the default profile: a bare command already reaches its queue. A message that goes out
 * for any other candidate must print it, or the command it suggests acts on the default queue.
 */
export function profileSelector(profile: { readonly id: string; readonly candidateName: string }): string {
  if (profile.id === DEFAULT_PROFILE_ID) return "";
  const first = (profile.candidateName.trim().split(/\s+/)[0] ?? "").toLowerCase();
  return resolveProfileToken(first) === profile.id ? first : profile.id;
}

/**
 * Free text ("tashi", "all", "wife-nl-finance") to a query scope.
 *
 * ONE COPY, since 2026-09-08. `job-state.ts` and `jobs-csv.ts` each carried a
 * byte-identical nine-line version of this plus its own `ALL_PROFILES_TOKENS`
 * set — the tool that LISTS a candidate's rows and the tool that EXPORTS them,
 * resolving "whose rows are these" independently. That is exactly the rule that
 * must not be allowed to drift between two commands the founder uses
 * interchangeably.
 *
 * Returns `{}` for absent input, so the caller's own default applies (which is
 * `DEFAULT_PROFILE_ID` in `profileCondition`, never "every profile"), and an
 * `error` string on an unrecognised name rather than a silent fallback — an
 * unmatched name is a question, not a default.
 *
 * `ALL_PROFILES` stays a symbol owned by db/job-queries.ts; this returns it
 * untouched. Typed loosely here only to keep tools → db a one-way import.
 */
export const ALL_PROFILES_TOKENS: ReadonlySet<string> = new Set([
  "all",
  "both",
  "everyone",
  "everybody",
]);

export function resolveProfileScope<A>(
  raw: string | undefined,
  allProfiles: A,
): { profileId?: string | A; error?: string } {
  if (raw === undefined) return {};
  const normalized = raw.trim().toLowerCase();
  if (ALL_PROFILES_TOKENS.has(normalized)) return { profileId: allProfiles };
  const resolved = resolveProfileToken(raw);
  if (resolved) return { profileId: resolved };
  const known = listProfiles()
    .map((p) => p.id)
    .join(", ");
  return { error: `Unknown profile "${raw}". Known profiles: ${known}, or "all".` };
}
