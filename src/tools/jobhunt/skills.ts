/**
 * FounderOS — skill-signal extraction
 * ===================================
 * Turns a job posting body into the set of technologies it asks for.
 *
 * Pure and deterministic: no network, no model, no DB. That is the point —
 * frequency counts across hundreds of postings only mean something if the
 * extractor gives the same answer to the same text every time.
 *
 * TWO INVARIANTS, both of which look like details and are not:
 *
 *   1. A term is counted ONCE PER POSTING, never once per occurrence. A posting
 *      that says "Kubernetes" eight times is one employer asking for Kubernetes.
 *      Counting occurrences would let the most verbose postings write the table.
 *
 *   2. Matching uses non-alphanumeric boundaries, not substring search, so
 *      "rag" does not fire inside "ragged" and "go" does not fire inside "going".
 *      (Short English words are excluded from the alias lists entirely — see
 *      skills-dictionary.ts.)
 *
 * The unknown-term pass is the dictionary's escape hatch: technology-shaped
 * tokens the dictionary has never heard of are recorded so the founder can
 * promote genuinely rising ones (this is how "MCP" would have been caught in
 * 2025). It is deliberately conservative and its output is only ever REPORTED
 * above a frequency threshold — see gaps.ts.
 */

import {
  FINANCE_SKILL_DICTIONARY,
  getSkillDictionary,
  SKILL_DICTIONARY,
  type SkillCategory,
  type SkillTerm,
} from "./skills-dictionary.js";

/** Dictionary categories plus the bucket for terms it has never heard of. */
export type SignalCategory = SkillCategory | "unknown";

export interface ExtractedSignal {
  readonly term: string;
  readonly category: SignalCategory;
}

/**
 * Canonical term → category, built once so lookups don't rescan the dictionary.
 *
 * Built from the UNION of every profile's dictionary, not just the tech one —
 * `categoryOf` takes no profile argument, so a term-only lookup must resolve
 * correctly regardless of which profile matched it. Term names are namespaced
 * by profession in practice (finance terms like "IFRS" don't collide with tech
 * ones), so a union is safe as well as simple.
 */
const TERM_CATEGORY: ReadonlyMap<string, SkillCategory> = new Map(
  [...SKILL_DICTIONARY, ...FINANCE_SKILL_DICTIONARY].map((entry) => [entry.term, entry.category]),
);

/** The dictionary category a matched term belongs to, or undefined for anything not in it. */
export function categoryOf(term: string): SkillCategory | undefined {
  return TERM_CATEGORY.get(term);
}

/** Bound the text we scan so one pathological posting can't stall the sweep. */
const MAX_SCAN_CHARS = 40_000;

function escapeRegex(literal: string): string {
  return literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/**
 * Alias → anchored matcher. Boundaries are "not alphanumeric" rather than \b
 * because \b sits between "c" and "+", so /\bc\+\+\b/ never matches "C++".
 *
 * The optional trailing `s` accepts the plural, and it is load-bearing rather
 * than tidy. MEASURED IN PROD 2026-09-07: `/opt/founderos-data/cv/ai/cv.md`
 * lists "vector databases", the tailored CV wrote "Vector Database", the
 * trailing "s" failed the lookahead — and `verifyCvClaims` reported a truthful,
 * grounded skill as a fabricated claim and blocked the application PDF. 21 of
 * 22 tailor attempts had failed at that gate against 2 applications ever sent,
 * so an English plural was sitting on the last mile of the whole pipeline.
 *
 * Only `s`, never `es`: "es" would let a two-letter alias like "go" match
 * "goes", and a language name colliding with a common verb is exactly the false
 * positive the lookarounds exist to prevent. Aliases needing "es" (there are
 * none today) should be spelled out in the dictionary instead.
 */
function aliasPattern(alias: string): RegExp {
  return new RegExp(`(?<![a-z0-9])${escapeRegex(alias)}s?(?![a-z0-9])`);
}

type Compiled = ReadonlyArray<{ entry: SkillTerm; patterns: readonly RegExp[] }>;

/** Compiled once per dictionary name, lazily, and cached — the sweep re-uses
 *  these across every posting. Multi-profile: "tech" (default) and "finance"
 *  each get their own compiled set so screening one profile never matches the
 *  other's vocabulary. */
const compiledByDictionary = new Map<string, Compiled>();
const knownSurfaceFormsByDictionary = new Map<string, ReadonlySet<string>>();

function getCompiled(dictionaryName: string): Compiled {
  const cached = compiledByDictionary.get(dictionaryName);
  if (cached) return cached;
  const dictionary = getSkillDictionary(dictionaryName);
  const compiled = dictionary.map((entry) => ({
    entry,
    patterns: entry.aliases.map(aliasPattern),
  }));
  compiledByDictionary.set(dictionaryName, compiled);
  return compiled;
}

function getKnownSurfaceForms(dictionaryName: string): ReadonlySet<string> {
  const cached = knownSurfaceFormsByDictionary.get(dictionaryName);
  if (cached) return cached;
  const dictionary = getSkillDictionary(dictionaryName);
  const forms = new Set(dictionary.flatMap((e) => [e.term.toLowerCase(), ...e.aliases]));
  knownSurfaceFormsByDictionary.set(dictionaryName, forms);
  return forms;
}

/**
 * The words in `text` that made `term` match: its own name and any aliases.
 * "ETL" matches the phrase "data pipelines", which a reader cannot link to the
 * word "ETL" (T-36), so a repair prompt must quote what was actually written.
 */
export function matchedSurfaceForms(term: string, text: string, dictionaryName = "tech"): string[] {
  const entry = getSkillDictionary(dictionaryName).find((e) => e.term === term);
  if (!entry) return [];
  const haystack = text.slice(0, MAX_SCAN_CHARS).toLowerCase();
  return [entry.term.toLowerCase(), ...entry.aliases].filter(
    (form, i, all) => all.indexOf(form) === i && aliasPattern(form).test(haystack),
  );
}

/**
 * Extract the dictionary terms a posting asks for. Returns a de-duplicated,
 * stably ordered list (dictionary order), so two runs over the same text
 * produce byte-identical output.
 *
 * `dictionaryName` selects the vocabulary — "tech" (default, Pushkar's profile)
 * or "finance" (Wife's profile). Without this parameter, screening Wife's
 * finance postings against the tech dictionary returns zero matched skills for
 * every posting, so every role ranks last in the overlap-scored brief.
 */
export function extractSkillTerms(description: string, dictionaryName = "tech"): ExtractedSignal[] {
  const haystack = description.slice(0, MAX_SCAN_CHARS).toLowerCase();
  if (haystack.trim().length === 0) return [];

  const found: ExtractedSignal[] = [];
  for (const { entry, patterns } of getCompiled(dictionaryName)) {
    if (patterns.some((p) => p.test(haystack))) {
      found.push({ term: entry.term, category: entry.category });
    }
  }
  return found;
}

// ── Unknown-term pass ─────────────────────────────────────────────────────────

/**
 * Tokens that pass the technology shape test but are business, legal, or
 * geographic noise. Everything here would otherwise recur in every Dutch
 * posting and drown the signal.
 */
const UNKNOWN_STOPWORDS: ReadonlySet<string> = new Set([
  // Geography / legal entity
  "eu", "nl", "uk", "usa", "us", "emea", "apac", "bv", "nv", "gmbh", "llc",
  "inc", "ltd", "plc", "kvk", "btw", "iban", "ind", "gdpr", "avg", "kyc", "aml",
  // Business / HR
  "hr", "cv", "ceo", "cto", "coo", "cfo", "cio", "vp", "svp", "evp", "it",
  "kpi", "kpis", "okr", "okrs", "ote", "wfh", "pto", "b2b", "b2c", "saas",
  "roi", "sme", "ux", "ui", "qa", "pm", "po", "sla", "nda", "faq", "tbd",
  // Education
  "phd", "msc", "bsc", "mba", "bs", "ms", "ba", "hbo", "wo", "mbo",
  // Time / misc
  "am", "pm", "id", "ok", "ps", "eod", "eta", "fte", "ftes",
  // Generic technical vocabulary — real words, but they describe everything and
  // therefore distinguish nothing. All observed in the first live run (2026-07-29).
  "api", "apis", "sdk", "sdks", "ide", "cli", "gui", "os", "vm", "vms", "pc",
  "http", "https", "url", "urls", "json", "xml", "yaml", "csv", "html", "css",
  "bi", "crm", "erp", "cms", "orm", "mvp", "poc", "eol", "ssl", "tls", "ssh",
  // Halves of dictionary terms that also appear standalone (CI/CD → "CI", "CD").
  "ci", "cd", "ml", "ai",
]);

/** CamelCase (LangGraph, PyTorch, DevOps) or a short all-caps acronym (MCP). */
const CAMEL_OR_ACRONYM = /^(?:[A-Z][a-z0-9]*(?:[A-Z0-9][A-Za-z0-9]*)+|[A-Z]{2,6})$/;

/** Split on anything that can't be inside a technology name. */
const TOKEN_SPLIT = /[^A-Za-z0-9.+#-]+/;

/**
 * Technology-shaped tokens the dictionary doesn't know, once per posting.
 *
 * `companyName` is excluded because CamelCase brand names ("TravelBase") pass
 * the shape test and would otherwise be indistinguishable from a real emerging
 * technology in the report.
 */
export function extractUnknownTerms(description: string, companyName = "", dictionaryName = "tech"): string[] {
  const companyTokens = new Set(
    companyName.split(TOKEN_SPLIT).filter(Boolean).map((t) => t.toLowerCase()),
  );
  const knownSurfaceForms = getKnownSurfaceForms(dictionaryName);

  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of description.slice(0, MAX_SCAN_CHARS).split(TOKEN_SPLIT)) {
    const token = raw.replace(/^[.+#-]+|[.+#-]+$/g, "");
    if (token.length < 2 || token.length > 20) continue;
    if (!CAMEL_OR_ACRONYM.test(token)) continue;

    const lower = token.toLowerCase();
    if (seen.has(lower)) continue;
    if (knownSurfaceForms.has(lower)) continue;
    if (UNKNOWN_STOPWORDS.has(lower)) continue;
    if (companyTokens.has(lower)) continue;

    seen.add(lower);
    out.push(token);
  }
  return out;
}

/**
 * Everything one posting contributes to `cv_signals`: known terms with their
 * category, plus unknown candidates tagged for review.
 */
export function signalsForPosting(
  description: string,
  companyName = "",
  dictionaryName = "tech",
): ExtractedSignal[] {
  return [
    ...extractSkillTerms(description, dictionaryName),
    ...extractUnknownTerms(description, companyName, dictionaryName).map((term) => ({
      term,
      category: "unknown" as const,
    })),
  ];
}
