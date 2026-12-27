/**
 * Sendable rate per platform (T-54), pure.
 * Measured from apply-lane history: a row the pass could fill (auto, needs_you) counts as sendable, a hand_off
 * (bot check, Workday, aggregator page, unusable form) does not. Grouped by the platform the form URL classifies
 * to (classifyFormUrl); a company-hosted page is grouped by its host once seen. It only breaks ties in the brief:
 * fit stays the primary sort. The DB read lives in src/db/apply-scoreboard-queries.ts.
 */

import { classifyFormUrl } from "./form-platform.js";

/** Lane history window the rate is measured over. */
export const SENDABLE_WINDOW_DAYS = 30;
/** Fewer laned rows than this and a platform has no rate yet: a rate off 2 rows is noise. */
export const MIN_SAMPLE = 5;

export interface LaneSample {
  readonly url: string | null;
  readonly lane: string | null;
}

export interface PlatformRate {
  readonly key: string;
  readonly sendable: number;
  readonly total: number;
  readonly rate: number;
}

export interface SendableRates {
  readonly byKey: ReadonlyMap<string, PlatformRate>;
  /** Rate over every laned row: what a platform with no history is assumed to be. */
  readonly overall: number;
}

export const EMPTY_RATES: SendableRates = { byKey: new Map(), overall: 0.5 };

const hostOf = (url: string): string => {
  const lowered = url.trim().toLowerCase().replace(/^https?:\/\//, "");
  return (lowered.split(/[/?#:]/)[0] ?? "").replace(/^www\./, "");
};

/** Group key for a URL: the ATS platform name, else the host. Null when there is no usable URL. */
export function platformKey(url: string | null | undefined): string | null {
  if (!url || !/^https?:\/\//i.test(url.trim())) return null;
  const check = classifyFormUrl(url);
  if (check.supported && check.platform !== "generic") return check.platform;
  return hostOf(url) || null;
}

export function computeSendableRates(samples: readonly LaneSample[]): SendableRates {
  const acc = new Map<string, { sendable: number; total: number }>();
  let sendable = 0;
  let total = 0;
  for (const s of samples) {
    if (s.lane !== "auto" && s.lane !== "needs_you" && s.lane !== "hand_off") continue;
    const key = platformKey(s.url);
    if (!key) continue;
    const ok = s.lane !== "hand_off";
    const cur = acc.get(key) ?? { sendable: 0, total: 0 };
    cur.total += 1;
    if (ok) cur.sendable += 1;
    acc.set(key, cur);
    total += 1;
    if (ok) sendable += 1;
  }
  const byKey = new Map<string, PlatformRate>();
  for (const [key, v] of acc) byKey.set(key, { key, ...v, rate: v.sendable / v.total });
  return { byKey, overall: total > 0 ? sendable / total : EMPTY_RATES.overall };
}

/** The measured rate for a URL's platform, or null when it has too little history. */
export function rateForUrl(rates: SendableRates, url: string | null | undefined): PlatformRate | null {
  const key = platformKey(url);
  const r = key ? rates.byKey.get(key) : undefined;
  return r && r.total >= MIN_SAMPLE ? r : null;
}

/** Rate used to order rows: the measured one, else the overall rate. */
export const rankRateForUrl = (rates: SendableRates, url: string | null | undefined): number => rateForUrl(rates, url)?.rate ?? rates.overall;

const LABELS: Readonly<Record<string, string>> = {
  greenhouse: "Greenhouse", lever: "Lever", ashby: "Ashby", workable: "Workable", recruitee: "Recruitee",
  smartrecruiters: "SmartRecruiters", personio: "Personio", teamtailor: "Teamtailor", bamboohr: "BambooHR",
};
export const platformLabel = (key: string): string => LABELS[key] ?? key;

/** Short founder-facing phrase for a brief row, or null when the platform has no rate yet. */
export function sendableLine(rates: SendableRates, url: string | null | undefined): string | null {
  const r = rateForUrl(rates, url);
  if (!r) return null;
  return `we can send about ${Math.round(r.rate * 100)}% of ${platformLabel(r.key)} roles`;
}

/** One line per platform for the nightly scoreboard, best first. */
export function sendableScoreboardLines(rates: SendableRates): string[] {
  return [...rates.byKey.values()]
    .filter((r) => r.total >= MIN_SAMPLE)
    .sort((a, b) => b.rate - a.rate || b.total - a.total || a.key.localeCompare(b.key))
    .map((r) => `${platformLabel(r.key)}: ${Math.round(r.rate * 100)}% sendable (${r.sendable} of ${r.total})`);
}
