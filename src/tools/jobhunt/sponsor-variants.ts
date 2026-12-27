/**
 * Name shapes that carry the right company but never reach a register key (T-101).
 *
 * Board-slug names run the words together ("Schubergphilis", "Teampicnic") and
 * some feeds add a country word ("Deloitte Netherlands"), so the identity tokens
 * are not a subset of any register entry. Two narrow rules, both exact on a
 * derived key rather than fuzzy, so a miss stays a miss:
 *  1. Run-together: the ad name with spaces removed equals a multi-word register
 *     key with spaces removed, and only one register name has that key.
 *  2. Brand family: the ad name was only changed by a locale word or a "team"
 *     prefix, and every register entry whose FIRST word is that brand is a
 *     plain entity of it (no digits: "Intel 471" is not Intel). The brand must
 *     be rare in the register. A bare ad name never takes this path, so "ASML"
 *     with two entities still goes to a human.
 */
import { stripLocale, stripRegistryPrefix, type AliasHit } from "./sponsor-aliases.js";
import { normaliseCompanyName, type SponsorIndex } from "./sponsor-match.js";

const MIN_COLLAPSED_LENGTH = 8;
const MAX_FAMILY_ENTRIES = 10;

const collapsedCache = new WeakMap<SponsorIndex, ReadonlyMap<string, string | null>>();

/** space-free key → register name; null when two register names collapse alike. */
function collapsedIndex(index: SponsorIndex): ReadonlyMap<string, string | null> {
  const memo = collapsedCache.get(index);
  if (memo) return memo;
  const out = new Map<string, string | null>();
  for (const [key, registered] of index) {
    if (!key.includes(" ")) continue;
    const joined = key.replace(/ /g, "");
    if (joined.length < MIN_COLLAPSED_LENGTH) continue;
    out.set(joined, out.has(joined) ? null : registered);
  }
  collapsedCache.set(index, out);
  return out;
}

/** "Schubergphilis" for "Schuberg Philis B.V.". One-word ad names only. */
export function resolveRunTogether(rawName: string, index: SponsorIndex): AliasHit | null {
  const normalised = normaliseCompanyName(stripRegistryPrefix(rawName));
  if (normalised.includes(" ") || normalised.length < MIN_COLLAPSED_LENGTH) return null;
  const hit = collapsedIndex(index).get(normalised);
  return hit ? { registered: hit, via: "run-together name" } : null;
}

interface BrandFamily {
  readonly entries: readonly string[];
  /** Per entry, the sorted identity tokens after the brand word. */
  readonly rests: readonly string[];
}

function findBrandFamily(rawName: string, index: SponsorIndex): BrandFamily | null {
  const normalised = normaliseCompanyName(stripRegistryPrefix(rawName));
  const base = stripLocale(normalised);
  let brand = base;
  let changed = base !== normalised;
  if (!brand.includes(" ") && /^team[a-z]{4,}$/.test(brand)) {
    brand = brand.slice(4);
    changed = true;
  }
  if (!changed || brand.includes(" ") || brand.length < 4) return null;

  const entries: string[] = [];
  const rests: string[] = [];
  for (const [key, registered] of index) {
    const [first, ...rest] = key.split(" ");
    if (first !== brand) continue;
    if (rest.some((t) => /\d/.test(t))) return null;
    entries.push(registered);
    rests.push([...rest].sort().join(" "));
  }
  if (entries.length === 0 || entries.length > MAX_FAMILY_ENTRIES) return null;
  return { entries, rests };
}

/**
 * "Teampicnic" / "Deloitte Netherlands": brand plus a locale word or "team" prefix.
 * Resolves only when the family is one entity, or every entity carries the same
 * identity tokens beyond the brand (T-106). Several unrelated entities sharing a
 * first word ("Nova Cleaning", "Nova Foods") stay with a human.
 */
export function resolveBrandFamily(rawName: string, index: SponsorIndex): AliasHit | null {
  const family = findBrandFamily(rawName, index);
  if (!family || new Set(family.rests).size !== 1) return null;
  return { registered: family.entries[0]!, via: "brand family (locale/team word removed)" };
}

/** The family entries a brand-family ad name could mean; empty when it is no family. */
export function brandFamilyCandidates(rawName: string, index: SponsorIndex): readonly string[] {
  return findBrandFamily(rawName, index)?.entries ?? [];
}
