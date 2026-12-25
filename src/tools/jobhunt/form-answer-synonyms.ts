/**
 * FounderOS — stored answers the form labels do not name literally
 * ================================================================
 * "How soon can you join (In days) ?" asks for apply-profile.json answers.notice_period_days, and "Years of
 * experience" with a closed list asks for the bucket that holds answers.years_experience. Nothing here invents a
 * value: when nothing usable is stored the field stays an ask. Eligibility, visa and self-identification never come
 * through here (form-brain handles them first).
 *
 * PURE (STANDARDS.md section 2).
 */

import type { ApplyProfile } from "./apply-profile.js";
import { matchChoiceOption, NOTICE_PHRASES, normalizeQuestionKey } from "./candidate-dossier.js";
import type { FormFillAction, ScrapedField } from "./form-brain.js";

/** Phrases that identify a pure EU/EEA citizenship question. */
const EU_CITIZENSHIP_PHRASES: readonly string[] = [
  "eu citizenship", "eu citizen", "eu eea citizen", "eu eea citizenship",
  "eea citizenship", "eea citizen", "european union citizen",
  "citizen of the european union", "citizenship of the european union",
];

/** Phrases asking whether the candidate is authorised to work (valid permit holders answer Yes). */
export const AUTHORIZATION_PHRASES: readonly string[] = [
  "authorized to work", "authorised to work", "right to work",
  "legally eligible", "legally authorized", "legally authorised",
  "valid work permit",
];

/** Phrases asking whether the candidate needs/requires visa sponsorship. */
export const SPONSORSHIP_ASK_PHRASES: readonly string[] = [
  "require sponsorship", "need sponsorship", "require visa", "require a visa",
  "need visa", "need a visa", "sponsorship required",
  "require employer sponsorship", "need employer sponsorship",
  "require work sponsorship", "need work sponsorship",
];

/** Phrases that indicate a combined eligibility/permit/visa question rather than pure EU citizenship. */
const NON_PURE_EU_PHRASES: readonly string[] = [
  ...AUTHORIZATION_PHRASES,
  ...SPONSORSHIP_ASK_PHRASES,
  "work permit", "werkvergunning", "tewerkstellingsvergunning", "visa", "sponsorship",
];

/** Negated or compound wording ("non EU citizen", "EU citizen or resident") is not the plain question: leave it to the founder. */
const EU_COMPOUND_OR_NEGATED = /\b(?:non|not|no|outside|other than|except|resident|residents|residence|resides|or)\b|n't|\bnon[- ]?eu/;

export const isEuCitizenshipOnly = (q: string): boolean =>
  EU_CITIZENSHIP_PHRASES.some((p) => q.includes(p)) &&
  !NON_PURE_EU_PHRASES.some((p) => q.includes(p)) &&
  !EU_COMPOUND_OR_NEGATED.test(q);

const CONSENT_HEAD = /^(?:data|privacy|gdpr|candidate|applicant|personal data|processing|data processing|data protection|privacy policy|gegevens|toestemming)(?: \w+){0,2} consent$|^consent(?: to (?:data|privacy|gdpr|processing|the processing|store|retain|keep).*)?$/;
const CONSENT_AGREE_START = /^(?:i |do you )?(?:agree|consent|acknowledge|accept|confirm)\b/;
const CONSENT_CONTEXT = /\b(?:privacy|gdpr|personal data|data protection|data processing|data privacy|data consent|terms and conditions|terms of (?:use|service)|privacy terms|gegevens|toestemming|talent pool|(?:store|retain|keep|process|processing) (?:my|your|the)? ?(?:personal )?data)\b/;
const AFFIRMATIVE_CONSENT = /\b(?:i agree|agree|i accept|accept|i consent|consent|acknowledge|confirm)\b/i;
const NEGATIVE_CONSENT = /\b(?:not|don'?t|disagree|decline|no)\b/i;

/** True when a label asks for data/privacy/GDPR consent (not an open interview question or work-auth assertion). */
export const isConsentLabel = (label: string): boolean => {
  const key = normalizeQuestionKey(label);
  return CONSENT_HEAD.test(key) || (CONSENT_AGREE_START.test(key) && CONSENT_CONTEXT.test(key));
};

/** Pick the affirmative option for a consent control when auto_consent is enabled, or null when ambiguous. */
export function pickConsentOption(options: readonly string[] | undefined): string | null {
  if (!options || options.length === 0) return "Yes";
  if (options.length === 1) return options[0]!;
  return (
    matchChoiceOption("Yes", options) ??
    options.find((o) => AFFIRMATIVE_CONSENT.test(o) && !NEGATIVE_CONSENT.test(o)) ??
    null
  );
}

const hasPhrase = (key: string, phrase: string): boolean => ` ${key}`.includes(` ${phrase}`);

export const isNoticeQuestion = (label: string): boolean => {
  const key = normalizeQuestionKey(label);
  return NOTICE_PHRASES.some((p) => hasPhrase(key, p));
};

const isNegotiableNoticeQuestion = (label: string): boolean =>
  isNoticeQuestion(label) && /\bnegotiable\b/.test(normalizeQuestionKey(label));

const valueAction = (f: ScrapedField, value: string, why: string): FormFillAction =>
  ({ selector: f.selector, label: f.label, kind: "value", value, confidence: 1, why });

const askAction = (f: ScrapedField, why: string): FormFillAction => ({
  selector: f.selector, label: f.label, kind: "ask", question: f.label, required: f.required,
  fieldType: f.type, options: f.options, why,
});

/** Inclusive [low, high] a bucket option such as "3-5 years", "10+", "Less than 1 year" or "30 days" covers. */
export function optionRange(option: string, unitDays = false): readonly [number, number] | null {
  const o = option.toLowerCase().replace(/[–—]/g, "-");
  if (/\b(?:immediate|asap)/.test(o)) return [0, 0];
  const n = (re: RegExp): number | null => {
    const m = re.exec(o);
    return m ? Number(m[1]) : null;
  };
  const scale = unitDays ? (/week/.test(o) ? 7 : /month/.test(o) ? 30 : 1) : 1;
  const span = /(\d+)\s*(?:-|to)\s*(\d+)/.exec(o);
  const less = n(/(?:less than|under|below|fewer than)\s*(\d+)/);
  const upTo = n(/(?:up to|max(?:imum)?)\s*(\d+)/);
  const more = n(/(?:more than|over|above|greater than)\s*(\d+)/);
  const atLeast = n(/(?:at least\s*)?(\d+)\s*(?:\+|or more|and above|or above|plus)/) ?? n(/at least\s*(\d+)/);
  const exact = n(/^\D*(\d+)\D*$/);
  const range: readonly [number, number] | null = span ? [Number(span[1]) * scale, Number(span[2]) * scale]
    : less !== null ? [0, (less - 1) * scale]
    : upTo !== null ? [0, upTo * scale]
    : more !== null ? [(more + 1) * scale, Infinity]
    : atLeast !== null ? [atLeast * scale, Infinity]
    : exact !== null ? [exact * scale, exact * scale]
    : null;
  return range;
}

/** The single option whose range holds `n` (whole units), or null when none or several do. */
export function bucketOption(n: number, options: readonly string[], unitDays = false): string | null {
  const whole = Math.floor(n);
  const hits = options.filter((o) => {
    const r = optionRange(o, unitDays);
    return r !== null && whole >= r[0] && whole <= r[1];
  });
  return hits.length === 1 ? hits[0]! : null;
}

const wantsDays = (f: ScrapedField): boolean =>
  f.type === "number" || /\bdays\b/.test(normalizeQuestionKey(f.label));

/** Days for a days field. Detail words that give no number ("One month after offer") veto the count: the dossier's own wording wins. */
const daysFrom = (a: NonNullable<ApplyProfile["answers"]>): string | undefined => {
  const detail = a.notice_period_detail ?? "";
  const fromDetail = /^\s*(\d+)/.exec(detail)?.[1] ?? (/immediate|asap/i.test(detail) ? "0" : undefined);
  if (detail.trim() && fromDetail === undefined) return undefined;
  return a.notice_period_days === undefined ? fromDetail : String(a.notice_period_days);
};

/** Answer a yes/no "Is your notice period negotiable?" question strictly from profile fields. */
function negotiableNoticeAction(field: ScrapedField, a: NonNullable<ApplyProfile["answers"]>, why: string): FormFillAction {
  const detail = a.notice_period_detail?.trim() ?? "";
  let answer: "Yes" | "No" | null = null;
  if (/\b(?:not|non|no|cannot|can't|isn't|aren't|never|fixed|firm)\b|n't|non-?negotiable/i.test(detail)) answer = "No";
  else if (/\bnegotiable\b/i.test(detail)) answer = "Yes";
  else if (a.notice_period_days === 0) answer = "Yes";
  if (!answer) {
    return askAction(field, "notice period negotiability is not stated in notice_period_detail (and notice_period_days is not 0)");
  }
  if (field.options && field.options.length > 0) {
    const pick = matchChoiceOption(answer, field.options);
    return pick
      ? { selector: field.selector, label: field.label, kind: "choose", fieldType: field.type, option: pick, confidence: 0.95, why }
      : askAction(field, `no option matched "${answer}" for notice negotiability`);
  }
  return valueAction(field, answer, why);
}

/** Notice-period answer for a start-date question, or null when the label is something else. */
export function noticePeriodAction(field: ScrapedField, profile: ApplyProfile): FormFillAction | null {
  if (!isNoticeQuestion(field.label)) return null;
  const a = profile.answers ?? {};
  const why = "profile notice period";
  if (isNegotiableNoticeQuestion(field.label)) return negotiableNoticeAction(field, a, why);
  const days = daysFrom(a);
  if (field.options && field.options.length > 0) {
    const pick = days === undefined ? null : bucketOption(Number(days), field.options, true);
    return pick
      ? { selector: field.selector, label: field.label, kind: "choose", fieldType: field.type, option: pick, confidence: 0.95, why }
      : null;
  }
  if (wantsDays(field)) {
    return days === undefined ? askAction(field, "field asks for days and no notice_period_days is stored") : valueAction(field, days, why);
  }
  const detail = a.notice_period_detail?.trim();
  const text = detail || (a.notice_period_days === undefined ? undefined : a.notice_period_days === 0 ? "Immediately" : `${a.notice_period_days} days`);
  return text ? valueAction(field, text, why) : null;
}

/** "Years of experience" skills questions ("with Python") are about one skill, not the total, so they stay asks. */
export const SKILL_SCOPED = /\b(?:with|using|experience (?:in|as|on))\b/;

const CONSENT_FIELD_TYPES: ReadonlySet<ScrapedField["type"]> = new Set(["checkbox", "checkbox-group", "radio-group", "select"]);
const AFFIRMATIVE_ANSWER = /^(?:yes|true|ja|y|agree|accept|consent|i agree|i accept|i consent)$/i;

/** Consent fill (or ask) for flagged fields and consent-labelled checkbox/radio/select controls. */
export function consentAction(
  field: ScrapedField,
  profile: ApplyProfile,
  explicit: { readonly value: string; readonly source: string } | null = null,
): FormFillAction | null {
  if (!field.isConsent && !(CONSENT_FIELD_TYPES.has(field.type) && isConsentLabel(field.label))) return null;
  if (profile.answers?.auto_consent === true) {
    const pick = pickConsentOption(field.options);
    if (pick) {
      return {
        selector: field.selector, label: field.label || "Privacy / consent", kind: "choose",
        fieldType: field.type, option: pick, confidence: 1, why: "auto_consent enabled in candidate profile",
      };
    }
    return {
      selector: field.selector, label: field.label || "Consent checkbox", kind: "ask",
      question: field.label || "Accept privacy / data-processing terms?", required: field.required,
      fieldType: field.type, options: field.options && field.options.length > 0 ? field.options : ["Yes, accept"],
      why: "no affirmative consent option found",
    };
  }
  if (explicit) {
    const normExplicit = normalizeQuestionKey(explicit.value);
    const affirmative = AFFIRMATIVE_ANSWER.test(normExplicit);
    if (field.type === "checkbox") {
      // Scraped consent checkboxes carry options (e.g. ["Data Consent"]), so check checkbox before generic options.
      const pick = affirmative
        ? pickConsentOption(field.options)
        : !NEGATIVE_CONSENT.test(explicit.value) && field.options && field.options.length > 0
          ? matchChoiceOption(explicit.value, field.options)
          : null;
      if (pick) {
        return {
          selector: field.selector, label: field.label || "Privacy / consent", kind: "choose",
          fieldType: "checkbox", option: pick, confidence: 1, why: explicit.source,
        };
      }
    } else if (field.options && field.options.length > 0) {
      const matched = matchChoiceOption(explicit.value, field.options) ?? (affirmative ? pickConsentOption(field.options) : null);
      if (matched) {
        return {
          selector: field.selector, label: field.label || "Privacy / consent", kind: "choose",
          fieldType: field.type, option: matched, confidence: 1, why: explicit.source,
        };
      }
    } else {
      return valueAction(field, explicit.value, explicit.source);
    }
  }
  return {
    selector: field.selector, label: field.label || "Consent checkbox", kind: "ask",
    question: field.label || "Accept privacy / data-processing terms?", required: field.required,
    fieldType: field.type, options: field.options && field.options.length > 0 ? field.options : ["Yes, accept"],
    why: "consent and terms checkboxes require confirmation unless auto_consent is true",
  };
}

/** Choice-field fill for a Location control: matches "City, Country", then "City" (never country alone into a city option). */
export function locationChoiceAction(field: ScrapedField, profile: ApplyProfile, isLocationLabel: boolean): FormFillAction | null {
  if (!isLocationLabel || !field.options?.length) return null;
  const city = profile.answers?.location_city?.trim();
  const country = profile.answers?.location_country?.trim();
  if (!city) {
    if (!country) return null;
    const normCountry = normalizeQuestionKey(country);
    const exact = field.options.filter((o) => normalizeQuestionKey(o) === normCountry);
    return exact.length === 1
      ? { selector: field.selector, label: field.label, kind: "choose", fieldType: field.type, option: exact[0]!, confidence: 0.95, why: "matched location field" }
      : null;
  }
  const candidates = country ? [`${city}, ${country}`, city] : [city];
  const pick = candidates.map((v) => matchChoiceOption(v, field.options!)).find((o): o is string => o !== null && o !== undefined);
  return pick
    ? { selector: field.selector, label: field.label, kind: "choose", fieldType: field.type, option: pick, confidence: 0.95, why: "matched location field" }
    : null;
}

/** Years-of-experience bucket for a closed list, or null. */
export function experienceBucketAction(field: ScrapedField, profile: ApplyProfile, isYearsLabel: boolean): FormFillAction | null {
  const years = profile.answers?.years_experience;
  const key = normalizeQuestionKey(field.label);
  if (!isYearsLabel || years === undefined || !field.options?.length || SKILL_SCOPED.test(key)) return null;
  const pick = bucketOption(years, field.options);
  return pick
    ? { selector: field.selector, label: field.label, kind: "choose", fieldType: field.type, option: pick, confidence: 0.95, why: "profile years of experience" }
    : null;
}
