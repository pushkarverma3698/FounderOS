/**
 * FounderOS - code checks on what the model said about a funding article (T-132)
 * ==============================================================================
 * The feed text is untrusted and the model can be wrong or be steered by it, so nothing the model returns is
 * believed until these pure functions have matched it against the article's own title and summary:
 *   - the company name must appear in the source text, else the whole record is rejected;
 *   - the amount must appear in the source text, in the stated currency, else the whole record is rejected;
 *   - round, country and date that the source does not support are stored null instead.
 */

import { decodeEntities } from "./funded-feeds.js";

/** Relative tolerance when matching a model amount to a number written in the source ("4.5 million" vs 4.5). */
export const AMOUNT_TOLERANCE = 0.005;

const CURRENCY_MARKERS: Readonly<Record<string, readonly string[]>> = {
  EUR: ["€", "eur", "euro", "euros"],
  USD: ["$", "usd", "dollar", "dollars"],
  GBP: ["£", "gbp", "pound", "pounds"],
  CHF: ["chf", "swiss franc"],
  SEK: ["sek", "kronor"],
  DKK: ["dkk"],
  NOK: ["nok"],
  INR: ["₹", "inr", "rs", "rupee", "rupees", "crore", "lakh"],
  AUD: ["a$", "aud", "au$"],
  CAD: ["c$", "cad", "ca$"],
  SGD: ["s$", "sgd"],
  BRL: ["r$", "brl", "reais"],
  MXN: ["mxn", "pesos"],
  NGN: ["₦", "ngn", "naira"],
  ZAR: ["zar", "rand"],
  KES: ["kes", "ksh"],
  AED: ["aed", "dirham", "dirhams"],
  CNY: ["cny", "rmb", "yuan"],
  JPY: ["jpy", "yen", "¥"],
  IDR: ["idr", "rupiah"],
};

const UNIT_MULTIPLIER: Readonly<Record<string, number>> = {
  k: 0.001, thousand: 0.001, duizend: 0.001,
  m: 1, mn: 1, mm: 1, million: 1, miljoen: 1, mio: 1,
  b: 1000, bn: 1000, billion: 1000, miljard: 1000,
  lakh: 0.1, lakhs: 0.1, lac: 0.1, lacs: 0.1, crore: 10, crores: 10, cr: 10,
};

const NUMBER_WITH_UNIT = /(\d{1,3}(?:[.,]\d{3})+|\d+(?:[.,]\d+)?)\s*(billion|miljard|thousand|duizend|million|miljoen|mio|crores?|lakhs?|lacs?|cr|bn|mn|mm|k|m|b)?(?![\p{L}\p{N}])/giu;

/** Lowercase letters and digits only, single-spaced: the form both sides are compared in. */
function squash(text: string): string {
  return decodeEntities(text).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
}

/** True when `needle` appears in `haystack` as whole words. */
function hasWords(haystack: string, needle: string): boolean {
  const n = squash(needle);
  return n.length > 0 && ` ${squash(haystack)} `.includes(` ${n} `);
}

/** The company name must be in the source text. */
export function companyInSource(company: string, source: string): boolean {
  return hasWords(source, company);
}

function parseNumber(raw: string): number {
  const grouped = /^\d{1,3}(?:[.,]\d{3})+$/.test(raw);
  return Number(grouped ? raw.replace(/[.,]/g, "") : raw.replace(",", "."));
}

/** Every money-like number in the text, in millions. "$500m" is 500, "€250,000" is 0.25, "2.5 billion" is 2500. */
export function amountsInText(source: string): number[] {
  const out: number[] = [];
  for (const m of source.matchAll(NUMBER_WITH_UNIT)) {
    const value = parseNumber(m[1]!);
    if (!Number.isFinite(value)) continue;
    const unit = m[2]?.toLowerCase();
    out.push(unit ? value * (UNIT_MULTIPLIER[unit] ?? 1) : value / 1_000_000);
  }
  return out;
}

/** Does the source mention this currency by symbol, code or name? Unknown currencies are never corroborated. */
export function currencyInSource(currency: string, source: string): boolean {
  const markers = CURRENCY_MARKERS[currency.toUpperCase()];
  if (!markers) return false;
  const lower = source.toLowerCase();
  return markers.some((marker) => (/^[a-z ]+$/.test(marker) ? hasWords(lower, marker) : lower.includes(marker)));
}

/** The amount (millions) and its currency must both be in the source text. */
export function amountInSource(amountMillions: number, currency: string | null, source: string): boolean {
  if (!currency || !currencyInSource(currency, source)) return false;
  return amountsInText(source).some((found) => Math.abs(found - amountMillions) <= Math.max(Math.abs(amountMillions) * AMOUNT_TOLERANCE, 1e-6));
}

/** Words that show a round in the source. A round the source does not support is stored null. */
const ROUND_EVIDENCE: Readonly<Record<string, readonly string[]>> = {
  "pre-seed": ["pre seed"],
  seed: ["seed"],
  "series-a": ["series a"],
  "series-b": ["series b"],
  "series-c-plus": ["series c", "series d", "series e", "series f"],
  grant: ["grant"],
  debt: ["debt", "loan", "credit facility"],
};

export function roundInSource(round: string | null, source: string): string | null {
  if (!round || round === "other") return round;
  const evidence = ROUND_EVIDENCE[round];
  return evidence?.some((word) => hasWords(source, word)) ? round : null;
}

/** Country names and the words that point to them. The English region name is added from Intl. */
const COUNTRY_ALIASES: Readonly<Record<string, readonly string[]>> = {
  NL: ["netherlands", "dutch", "nederland", "amsterdam", "rotterdam", "eindhoven", "utrecht", "delft", "the hague", "groningen", "leiden"],
  GB: ["uk", "united kingdom", "british", "london", "england", "scotland", "edinburgh", "manchester", "cambridge"],
  US: ["us", "u s", "united states", "american", "san francisco", "new york", "silicon valley", "boston", "austin"],
  DE: ["germany", "german", "berlin", "munich"],
  FR: ["france", "french", "paris"],
  BE: ["belgium", "belgian", "brussels", "ghent"],
  IE: ["ireland", "irish", "dublin"],
  ES: ["spain", "spanish", "madrid", "barcelona"],
  SE: ["sweden", "swedish", "stockholm"],
  DK: ["denmark", "danish", "copenhagen"],
  FI: ["finland", "finnish", "helsinki"],
  NO: ["norway", "norwegian", "oslo"],
  CH: ["switzerland", "swiss", "zurich"],
  IN: ["india", "indian", "bengaluru", "bangalore", "mumbai", "delhi"],
  IL: ["israel", "israeli", "tel aviv"],
  EE: ["estonia", "estonian", "tallinn", "tartu"],
  CA: ["canada", "canadian", "toronto", "vancouver", "montreal", "ottawa"],
  AU: ["australia", "australian", "sydney", "melbourne", "brisbane"],
  NZ: ["new zealand", "auckland", "wellington"],
  SG: ["singapore", "singaporean"],
  ID: ["indonesia", "indonesian", "jakarta"],
  CN: ["china", "chinese", "beijing", "shanghai", "shenzhen"],
  JP: ["japan", "japanese", "tokyo"],
  KR: ["south korea", "korean", "seoul"],
  AE: ["uae", "dubai", "abu dhabi", "emirati"],
  SA: ["saudi", "riyadh"],
  EG: ["egypt", "egyptian", "cairo"],
  NG: ["nigeria", "nigerian", "lagos"],
  KE: ["kenya", "kenyan", "nairobi"],
  ZA: ["south africa", "south african", "cape town", "johannesburg"],
  BR: ["brazil", "brazilian", "sao paulo", "rio de janeiro"],
  MX: ["mexico", "mexican", "mexico city"],
  CO: ["colombia", "colombian", "bogota"],
  AR: ["argentina", "argentine", "buenos aires"],
  CL: ["chile", "chilean", "santiago"],
  PT: ["portugal", "portuguese", "lisbon", "porto"],
  PL: ["poland", "polish", "warsaw", "krakow"],
  AT: ["austria", "austrian", "vienna"],
  IT: ["italy", "italian", "milan", "rome"],
  LT: ["lithuania", "lithuanian", "vilnius"],
  LV: ["latvia", "latvian", "riga"],
};

/** The country code only when the source text names the country or one of its cities or demonyms. */
export function countryInSource(code: string | null, source: string): string | null {
  if (!code || !/^[A-Za-z]{2}$/.test(code)) return null;
  const upper = code.toUpperCase();
  let regionName: string | undefined;
  try {
    regionName = new Intl.DisplayNames(["en"], { type: "region" }).of(upper);
  } catch {
    regionName = undefined; // allow-failopen: an unknown region code only loses the name check, the aliases still apply
  }
  const words = [...(COUNTRY_ALIASES[upper] ?? []), ...(regionName && regionName !== upper ? [regionName] : [])];
  return words.some((w) => hasWords(source, w)) ? upper : null;
}

/** Model prose reduced to a safe short plain-text line: no links, no markup, clipped. */
export function cleanBlurb(text: string | null, max: number): string | null {
  if (!text) return null;
  const plain = text.replace(/<[^>]*>/g, " ").replace(/https?:\/\/\S+/gi, " ").replace(/\s+/g, " ").trim();
  if (!plain) return null;
  return plain.length <= max ? plain : `${plain.slice(0, max - 1).trimEnd()}…`;
}
