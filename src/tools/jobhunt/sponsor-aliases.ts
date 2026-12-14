/**
 * Name forms the IND register uses that a job ad does not (T-62).
 *
 * The register lists the Dutch ENTITY ("Capgemini Nederland B.V.") or the legal
 * name ("Coöperatieve Rabobank U.A."); ads carry the brand ("Capgemini"). Exact
 * matching left those `uncertain` and pushed real sponsors out of do_today.
 *
 * Two narrow, auditable rules, both biased to a miss over a false sponsor:
 *  1. Locale tokens ("Netherlands", "Nederland", "Benelux", "NL", "Dutch", "The") are stripped from the END of a name only. "Intel 471
 *     Europe" keeps "471"; "Planet Payment Netherlands" is not "Planet".
 *     "Europe"/"EU"/"EMEA" are deliberately NOT stripped: "Turing Europe" or
 *     "Logitech Europe S.A." can be a non-Dutch entity, so those stay with a human.
 *     Stripped keys that are a single common word do not count.
 *  2. A hand-checked alias table for brands whose register entry shares no prefix.
 *     Each target must exist in the register or the alias yields nothing.
 */
import { normaliseCompanyName, type SponsorIndex } from "./sponsor-match.js";

const LOCALE_TOKENS = new Set(["netherlands", "nederland", "benelux", "nl", "dutch", "the"]);

/** brand (normalised) -> register name, each checked by hand against the register. */
export const SPONSOR_ALIASES: ReadonlyMap<string, string> = new Map([
  ["rabobank", "Coöperatieve Rabobank U.A."],
  ["ing", "ING Bank N.V."],
  ["tomtom", "TomTom International B.V."],
  ["robeco", "Robeco Nederland B.V."],
]);

/** A company-registry number glued in front of the name by some feeds ("200510503Z Thermo Fisher ..."). */
export function stripRegistryPrefix(raw: string): string {
  return raw.replace(/^\s*\d{6,}[A-Za-z]?\s+/, "");
}

/** Drop trailing locale tokens from a normalised name, never the last one standing. */
export function stripLocale(normalised: string): string {
  const tokens = normalised.split(" ");
  while (tokens.length > 1 && LOCALE_TOKENS.has(tokens[tokens.length - 1]!)) tokens.pop();
  return tokens.join(" ");
}

export interface AliasHit {
  readonly registered: string;
  readonly via: string;
}

/** Registry-number prefix removed, or a hand-checked alias whose target is in the register. */
export function resolveExplicit(rawName: string, index: SponsorIndex): AliasHit | null {
  const cleaned = stripRegistryPrefix(rawName);
  const normalised = normaliseCompanyName(cleaned);
  if (cleaned !== rawName) {
    const exact = index.get(normalised);
    if (exact) return { registered: exact, via: "registry-number prefix removed" };
  }
  const alias = SPONSOR_ALIASES.get(stripLocale(normalised));
  const hit = alias ? index.get(normaliseCompanyName(alias)) : undefined;
  return hit ? { registered: hit, via: "alias table" } : null;
}

/**
 * The ad names the brand, the register names its Dutch entity. Sponsor only when
 * EVERY register entry overlapping the ad name is a locale variant of it: "ASML"
 * (also an Holding entity) or "Intel" (Intel 471, Intel Finance...) stay with a
 * human. `candidates` is the matcher's own overlap list. `identifying` guards a
 * single common word.
 */
export function resolveLocale(
  rawName: string,
  candidates: readonly string[],
  identifying: (key: string) => boolean,
): AliasHit | null {
  const query = stripLocale(normaliseCompanyName(stripRegistryPrefix(rawName)));
  if (candidates.length === 0 || !identifying(query)) return null;
  const same = candidates.every((c) => stripLocale(normaliseCompanyName(c)) === query);
  return same ? { registered: candidates[0]!, via: "local-entity suffix removed" } : null;
}
