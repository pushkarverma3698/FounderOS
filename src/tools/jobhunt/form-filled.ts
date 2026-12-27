/**
 * FounderOS — Filled answers (what the bot typed, for the hosted apply page)
 * ==========================================================================
 * Pure. `summariseFormPlan` calls `filledAnswerOf` once per field the bot filled, so the answer page
 * can show the value next to the label instead of the label alone. A value is the text typed, the
 * option chosen, or the attachment's file NAME (never its path, which holds the local directory).
 *
 * `editable` says whether the page may offer the value as an input. Saving an edit records
 * `question_bank[label] = answer`, which wins on the next re-fill (`explicitAnswerFor`), so a field is
 * editable only when that round trip is safe:
 *  - the label is the scraped label, not a made-up fallback, so the next scrape asks the same question;
 *  - the value is one line within the cap, because the stored answer is one line;
 *  - it is not a file, a CAPTCHA, a consent checkbox or a single checkbox, none of which is typed text.
 */

import { answerSourceOf, type AnswerSource } from "./answer-source.js";
import { captchaVendorSlug, invisibleAutosendOn, invisibleHcaptchaAutosendOn, passiveDatadomeAutosendOn, type CaptchaVisibility } from "./captcha-detect.js";
import type { FormFillAction, ScrapedField, ScrapedFieldKind } from "./form-brain.js";

/** Longest answer the page accepts or offers (the same cap `apply-answers` enforces on a post). */
export const MAX_ANSWER_CHARS = 2000;

export interface FilledAnswer {
  readonly label: string;
  readonly value: string;
  readonly fieldType: ScrapedFieldKind;
  readonly options?: readonly string[];
  readonly editable: boolean;
  /** Why the form brain chose this value, classed (answer-source.ts). Auto-send reads it; the answer page does not. */
  readonly source?: AnswerSource;
  readonly confidence?: number;
}

type FilledAction = Exclude<FormFillAction, { kind: "ask" }>;

/** The last segment of a posix or a windows path. */
function fileNameOf(filePath: string): string {
  const parts = filePath.split(/[\\/]/);
  return parts[parts.length - 1] ?? filePath;
}

function valueOf(action: FilledAction): string {
  return action.kind === "value" ? action.value : action.kind === "choose" ? action.option : fileNameOf(action.path);
}

function hasLineBreak(value: string): boolean {
  return /[\r\n]/.test(value);
}

export function filledAnswerOf(action: FilledAction, fields: readonly ScrapedField[]): FilledAnswer {
  const field = fields.find((f) => f.selector === action.selector);
  const fieldType: ScrapedFieldKind = action.kind === "file" ? "file" : action.kind === "choose" ? action.fieldType : (field?.type ?? "text");
  const value = valueOf(action);
  const typed = fieldType !== "file" && fieldType !== "captcha" && fieldType !== "checkbox";
  const editable =
    typed &&
    field !== undefined &&
    field.label.trim() !== "" &&
    field.isConsent !== true &&
    !hasLineBreak(value) &&
    value.length <= MAX_ANSWER_CHARS;
  return {
    label: action.label,
    value,
    fieldType,
    ...(field?.options && field.options.length > 0 ? { options: [...field.options] } : {}),
    editable,
    source: answerSourceOf(action.why),
    confidence: action.confidence,
  };
}

export type UnansweredQuestion = Extract<FormFillAction, { kind: "ask" }>;

/** T-122: probe facts recorded on a blocked bot-check form so lane reasons split by cause. */
export interface CaptchaProbeSummary {
  readonly vendor: string;
  readonly visibleChallenge: CaptchaVisibility;
  readonly flagOn: boolean;
}

export interface FormPlanSummary {
  readonly filled: number;
  readonly total: number;
  readonly filledLabels: readonly string[];
  readonly filledAnswers: readonly FilledAnswer[];
  readonly unanswered: readonly UnansweredQuestion[];
  readonly requiredUnanswered: readonly UnansweredQuestion[];
  readonly hasCaptcha: boolean;
  /** The vendor the scraper named ("reCAPTCHA Enterprise", "Cloudflare Turnstile"...); absent when the widget was unnamed. */
  readonly captchaVendor?: string;
  /** T-122: probe facts behind hasCaptcha (vendor slug, visibleChallenge, and whether the invisible flag was on). */
  readonly captchaProbe?: CaptchaProbeSummary;
  /** T-94: set when the form's only bot check is an invisible reCAPTCHA Enterprise and the flag let it through. */
  readonly invisibleBotCheck?: string;
  readonly readyToSubmit: boolean;
  /** Every scraped field in the form's own order (no CAPTCHA widgets), with the value the bot filled when it did. The hand-off panel reads it. */
  readonly formFields?: readonly { readonly label: string; readonly fieldType: string; readonly value?: string }[];
}

function aggregateVisibility(captchaFields: readonly ScrapedField[]): CaptchaVisibility | undefined {
  if (captchaFields.length === 0) return undefined;
  if (captchaFields.some((f) => f.visibleChallenge === "true")) return "true";
  if (captchaFields.every((f) => f.visibleChallenge === "false")) return "false";
  return captchaFields.some((f) => f.visibleChallenge !== undefined) ? "unknown" : undefined;
}

export function summariseFormPlan(
  actions: readonly FormFillAction[],
  fields: readonly ScrapedField[] = [],
  verifiedSelectors?: ReadonlySet<string>,
  opts: { readonly invisibleAutosend?: boolean; readonly invisibleHcaptchaAutosend?: boolean; readonly passiveDatadomeAutosend?: boolean } = {},
): FormPlanSummary {
  const captchaFields = fields.filter((f) => f.isCaptcha || f.type === "captcha");
  const captchaField = captchaFields[0];
  // T-94 / T-116 / T-117: gate each vendor on its own flag; mixed or unknown vendors never count as invisible-only.
  const recaptchaFlagOn = opts.invisibleAutosend ?? invisibleAutosendOn();
  const hcaptchaFlagOn = opts.invisibleHcaptchaAutosend ?? invisibleHcaptchaAutosendOn();
  const datadomeFlagOn = opts.passiveDatadomeAutosend ?? passiveDatadomeAutosendOn();
  const fieldSlugs = captchaFields.map((f) => captchaVendorSlug(f.label));
  const singleSlug = fieldSlugs.length > 0 && fieldSlugs.every((s) => s !== null && s === fieldSlugs[0]) ? fieldSlugs[0] : null;
  const flagOn = singleSlug === "hcaptcha" ? hcaptchaFlagOn : singleSlug === "datadome" ? datadomeFlagOn : recaptchaFlagOn;
  const vendorAllowed = singleSlug === "recaptcha-enterprise" || singleSlug === "hcaptcha" || singleSlug === "datadome";
  const invisibleOnly = flagOn && vendorAllowed && captchaFields.every((f) => f.invisibleOnly === true);
  const hasCaptcha = captchaField !== undefined && !invisibleOnly;
  const vendorLabel = captchaField && captchaField.label !== "CAPTCHA" && captchaField.label.trim() !== "" ? captchaField.label : undefined;
  const visibleChallenge = aggregateVisibility(captchaFields);
  const captchaProbe: CaptchaProbeSummary | undefined =
    hasCaptcha && (vendorLabel !== undefined || visibleChallenge !== undefined)
      ? {
          vendor: vendorLabel ? (captchaVendorSlug(vendorLabel) ?? vendorLabel) : "unknown",
          visibleChallenge: visibleChallenge ?? "unknown",
          flagOn,
        }
      : undefined;
  const unanswered: UnansweredQuestion[] = [];
  const filledAnswers: FilledAnswer[] = [];

  for (const a of actions) {
    if (a.kind === "ask") {
      unanswered.push(a);
    } else if (!verifiedSelectors || verifiedSelectors.has(a.selector)) {
      filledAnswers.push(filledAnswerOf(a, fields));
    } else {
      unanswered.push({
        selector: a.selector, label: a.label, kind: "ask", question: a.label,
        required: true, fieldType: a.kind === "choose" ? a.fieldType : a.kind === "file" ? "file" : "text",
        why: "fill attempted on page but did not verify in DOM",
      });
    }
  }

  const filledLabels = filledAnswers.map((f) => f.label);
  const filledValue = new Map(filledAnswers.map((f) => [f.label, f.value] as const));
  const formFields = fields
    .filter((f) => !f.isCaptcha && f.type !== "captcha" && f.label.trim() !== "")
    .map((f) => ({ label: f.label, fieldType: f.type, ...(filledValue.has(f.label) ? { value: filledValue.get(f.label)! } : {}) }));
  const requiredUnanswered = unanswered.filter((u) => u.required);
  const optionalUnanswered = unanswered.filter((u) => !u.required);
  const orderedUnanswered = [...requiredUnanswered, ...optionalUnanswered];

  return {
    filled: filledLabels.length,
    total: actions.length,
    filledLabels,
    filledAnswers,
    unanswered: orderedUnanswered,
    requiredUnanswered,
    hasCaptcha,
    ...(vendorLabel && !invisibleOnly ? { captchaVendor: vendorLabel } : {}),
    ...(captchaProbe ? { captchaProbe } : {}),
    ...(invisibleOnly ? { invisibleBotCheck: vendorLabel ?? "reCAPTCHA Enterprise" } : {}),
    readyToSubmit: requiredUnanswered.length === 0 && !hasCaptcha,
    formFields,
  };
}
