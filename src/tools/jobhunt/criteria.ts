/**
 * IND salary criteria, by date
 * ============================
 * The permit salary criterion is revised by the IND **every 1 January**. The
 * previous implementation was a bare `4357` literal, which means it silently
 * becomes a wrong legal floor on 2027-01-01 — computing confident verdicts from
 * a number nobody checked.
 *
 * So this table carries explicit validity windows and the lookup returns null
 * outside them. A null is not a failure mode to paper over: the caller flags for
 * a human rather than asserting. Refusing to answer is the correct behaviour for
 * a legal threshold whose current value has not been verified.
 *
 * Figures are gross per month EXCLUDING the 8% holiday allowance, as published.
 */

/** Founder DOB — decides which age band applies (campaign doc, 2026-07-29). */
export const FOUNDER_DOB = new Date("1998-06-03T00:00:00Z");

/** Hours per year used to convert an annual floor to an hourly contract rate. */
export const FULL_TIME_HOURS_PER_YEAR = 2080;

export type HsmBand = "under-30" | "over-30" | "reduced";

interface CriterionWindow {
  readonly from: string;
  readonly to: string;
  readonly under30Monthly: number;
  readonly over30Monthly: number;
  readonly reducedMonthly: number;
}

/**
 * Verified against ind.nl for calendar 2026 (campaign doc §Constraints).
 * ADD A NEW ROW each January rather than editing one — an edited row silently
 * rewrites the history of every verdict already recorded.
 *
 * `reducedMonthly` is the IND *verlaagd salariscriterium* — the floor for someone
 * moving to a highly-skilled-migrant permit within three years of a Dutch
 * orientation year or degree. €3,122/month, re-verified against
 * ind.nl/en/required-amounts-income-requirements on 2026-09-05, alongside the
 * two standard bands (4,357 / 5,942) already in this row. It arrived on
 * 2026-09-05 with no source recorded, under a comment asserting verification —
 * a legal floor 28% below the standard one, deciding which of his wife's
 * applications are lawful to send.
 *
 * 2027: Staatscourant 2026, 43045 (SZW notice of 1 December 2026, amounts per
 * 1 January 2027, +3.80%), Besluit uitvoering Wet arbeid vreemdelingen art. 2.1.
 * Checked 2026-12-27; ind.nl still showed 2026 only that day.
 * https://zoek.officielebekendmakingen.nl/stcrt-2026-43045.html
 */
const CRITERIA: readonly CriterionWindow[] = [
  { from: "2026-01-01", to: "2026-12-31", under30Monthly: 4357, over30Monthly: 5942, reducedMonthly: 3122 },
  { from: "2027-01-01", to: "2027-12-31", under30Monthly: 4523, over30Monthly: 6168, reducedMonthly: 3241 },
];

export interface SalaryCriterion {
  readonly band: HsmBand;
  readonly monthly: number;
  readonly annualBase: number;
  readonly hourly: number;
  /** Human-readable source of the figure, for evidence strings. */
  readonly basis: string;
}

/** Whether the applicant is still inside the under-30 band on a given date. */
export function bandOn(date: Date, dob: Date = FOUNDER_DOB): HsmBand {
  const thirtieth = new Date(dob);
  thirtieth.setUTCFullYear(thirtieth.getUTCFullYear() + 30);
  return date < thirtieth ? "under-30" : "over-30";
}

/**
 * The criterion in force on a date, or null when that date falls outside every
 * verified window. Null means "unknown", never "zero" — a zero floor would pass
 * every posting.
 */
/**
 * `reducedUntil` is a DATE, and it used to be a boolean.
 *
 * The *verlaagd salariscriterium* applies to someone moving to a highly skilled
 * migrant permit within THREE YEARS of completing a Dutch orientation year or
 * obtaining a qualifying degree. It is time-boxed by law, and it was selected by
 * `permitBases.includes("zoekjaar")` — a string membership test on a profile
 * constant, permanent by construction, so it could never expire. The failure
 * direction was silent-permissive: the pipeline would go on clearing roles at a
 * floor 28% below the lawful one and say nothing.
 *
 * Absent means the standard band, never the reduced one. The reduced criterion is
 * a claim about a person's recent history, so it requires a date to be asserted;
 * an unset field is "we have not established this", which reads as "no".
 */
export function criterionOn(
  date: Date,
  dob: Date = FOUNDER_DOB,
  reducedUntil?: Date | null,
): SalaryCriterion | null {
  const iso = date.toISOString().slice(0, 10);
  const window = CRITERIA.find((w) => iso >= w.from && iso <= w.to);
  if (!window) return null;

  // Inclusive of the last day: the window is stated in whole days, and a floor
  // that lapses at an unstated hour is a floor nobody can check.
  const reduced = reducedUntil != null && iso <= reducedUntil.toISOString().slice(0, 10);
  const band = reduced ? "reduced" : bandOn(date, dob);
  const monthly = band === "reduced" ? window.reducedMonthly : band === "under-30" ? window.under30Monthly : window.over30Monthly;
  const annualBase = monthly * 12;

  return {
    band,
    monthly,
    annualBase,
    hourly: Math.round((annualBase / FULL_TIME_HOURS_PER_YEAR) * 100) / 100,
    basis: `IND ${window.from.slice(0, 4)} ${band} criterion, €${monthly}/month excl. holiday allowance`,
  };
}

/** Days before the last window ends at which the table must already cover the next one. */
export const CRITERIA_LEAD_DAYS = 21;

/** The last day any verified window covers, as an ISO date. */
export function lastCriteriaDay(): string {
  return CRITERIA.reduce((max, w) => (w.to > max ? w.to : max), CRITERIA[0]!.to);
}

/**
 * True when the table has a window for `today + leadDays`. CI goes red 21 days
 * before the last window ends, so the next row gets added once the new figures
 * are published (Staatscourant, early December).
 */
export function criteriaCoverAhead(today: Date = new Date(), leadDays: number = CRITERIA_LEAD_DAYS): boolean {
  const ahead = new Date(today.getTime() + leadDays * 86_400_000);
  return criterionOn(ahead) !== null;
}

/** The date the under-30 band lapses — after this an employer needs 36% more budget. */
export function bandExpiryDate(dob: Date = FOUNDER_DOB): Date {
  const d = new Date(dob);
  d.setUTCFullYear(d.getUTCFullYear() + 30);
  return d;
}
