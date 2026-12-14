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

/** "Deloitte Netherlands" / "Teampicnic": brand plus a locale word or "team" prefix. */
export function resolveBrandFamily(rawName: string, index: SponsorIndex): AliasHit | null {
  const normalised = normaliseCompanyName(stripRegistryPrefix(rawName));
  const base = stripLocale(normalised);
  let brand = base;
  let changed = base !== normalised;
  if (!brand.includes(" ") && /^team[a-z]{4,}$/.test(brand)) {
    brand = brand.slice(4);
    changed = true;
  }
  if (!changed || brand.includes(" ") || brand.length < 4) return null;

  const family: string[] = [];
  for (const [key, registered] of index) {
    const [first, ...rest] = key.split(" ");
    if (first !== brand) continue;
    if (rest.some((t) => /\d/.test(t))) return null;
    family.push(registered);
  }
  if (family.length === 0 || family.length > MAX_FAMILY_ENTRIES) return null;
  return { registered: family[0]!, via: "brand family (locale/team word removed)" };
}
