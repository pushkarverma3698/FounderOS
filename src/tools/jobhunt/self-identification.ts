/**
 * FounderOS — Voluntary self-identification (EEO) fields
 * ======================================================
 * Gender, Hispanic/Latino, race/ethnicity, veteran, disability and sexual-orientation questions are
 * voluntary. The fill picks the form's own decline option unless the candidate's profile sets
 * `answers.self_identification.<category>`. A learned `question_bank` answer does not count: QA runs
 * recorded some of those, and an answer stored once is not a choice to disclose it on every form.
 *
 * PURE (`STANDARDS.md` §2): no DOM, no file I/O.
 */

import type { ApplyProfile } from "./apply-profile.js";
import type { FormFillAction, ScrapedField } from "./form-brain.js";

export type SelfIdCategory = "gender" | "hispanic_latino" | "race" | "veteran" | "disability" | "sexual_orientation";

/** Checked in order: "Are you Hispanic/Latino?" is its own question, not a race question. */
const CATEGORY_PATTERNS: ReadonlyArray<readonly [SelfIdCategory, RegExp]> = [
  ["hispanic_latino", /\b(?:hispanic|latin[aox])\b/],
  ["race", /\b(?:race|racial|ethnicity|ethnic)\b/],
  ["veteran", /\bveteran\b/],
  ["disability", /\b(?:disability|disabled)\b/],
  ["sexual_orientation", /\b(?:sexual orientation|sexuality)\b/],
  ["gender", /\b(?:gender|sex|transgender)\b/],
];

const DECLINE =
  /\b(?:decline|prefer not|rather not|choose not|not wish|don t wish|do not want|don t want|not to (?:answer|disclose|say|specify|state|self identify|identify)|liever niet)\b/;

const CHOICE_TYPES: ReadonlySet<ScrapedField["type"]> = new Set(["select", "radio-group", "checkbox-group"]);
const TEXT_TYPES: ReadonlySet<ScrapedField["type"]> = new Set(["text", "textarea"]);
/** Anchored identifier pattern (name or id) for a disability-signature input; excludes siblings like `eeo[disabilitySignatureDate]`. */
export const DISABILITY_SIGNATURE_ID_PATTERN = "^(?:eeo\\[disability[-_]?signature\\]|(?:eeo[-_])?disability[-_]?signature)$";
const DISABILITY_SIGNATURE_ID = new RegExp(DISABILITY_SIGNATURE_ID_PATTERN, "i");
const PROFILE_DISABILITY_PREFIX = "answers.self_identification.disability";

const norm = (s: string): string => s.toLowerCase().replace(/[^a-z0-9]+/g, " ").trim();

export function selfIdCategoryOf(label: string): SelfIdCategory | null {
  const n = norm(label);
  return CATEGORY_PATTERNS.find(([, re]) => re.test(n))?.[0] ?? null;
}

/** "Decline To Self Identify", "I don't wish to answer", "Prefer not to say" … */
export function isDeclineAnswer(text: string): boolean {
  return DECLINE.test(norm(text));
}

/** The fill for a self-identification choice field, or null when `field` is not one (the normal fill runs). */
export function chooseSelfIdentification(field: ScrapedField, profile: ApplyProfile): FormFillAction | null {
  const category = CHOICE_TYPES.has(field.type) ? selfIdCategoryOf(field.label) : null;
  const options = field.options ?? [];
  if (!category || options.length === 0) return null;

  const setting = `answers.self_identification.${category}`;
  const choose = (option: string, why: string): FormFillAction => ({
    selector: field.selector, label: field.label, kind: "choose", fieldType: field.type, option, confidence: 1, why,
  });
  const ask = (why: string): FormFillAction => ({
    selector: field.selector, label: field.label, kind: "ask", question: field.label,
    required: field.required, fieldType: field.type, options, why,
  });
  const decline = options.find(isDeclineAnswer);
  const stated = profile.answers?.self_identification?.[category]?.trim();

  if (stated && isDeclineAnswer(stated)) {
    return decline ? choose(decline, `${setting} declines`) : ask(`${setting} declines and this form offers no decline option`);
  }
  if (stated) {
    const match = options.find((o) => norm(o) === norm(stated));
    return match ? choose(match, `${setting} in the candidate profile`) : ask(`${setting} matches none of these options`);
  }
  return decline ? choose(decline, `voluntary self-identification (${category}) declined: no ${setting} in the profile`) : null;
}

function candidateIds(field: ScrapedField): readonly string[] {
  const ids: string[] = [];
  if (field.name?.trim()) ids.push(field.name.trim());
  const nameAttr = /\[name="((?:\\.|[^"\\])+)"\]/i.exec(field.selector)?.[1];
  if (nameAttr) ids.push(nameAttr.replace(/\\(.)/g, "$1").trim());
  const idAttr = /\[id="((?:\\.|[^"\\])+)"\]/i.exec(field.selector)?.[1];
  if (idAttr) ids.push(idAttr.replace(/\\(.)/g, "$1").trim());
  const hashId = /^#((?:\\.|[^\s[.:>+~])+)$/.exec(field.selector.trim())?.[1];
  if (hashId) ids.push(hashId.replace(/\\(.)/g, "$1").trim());
  return ids;
}

/** True for a text/textarea disability-signature field (e.g. Lever/Greenhouse `eeo[disabilitySignature]`). */
export function isDisabilitySignatureField(field: ScrapedField): boolean {
  if (!TEXT_TYPES.has(field.type)) return false;
  const ids = candidateIds(field);
  if (ids.some((id) => DISABILITY_SIGNATURE_ID.test(id))) return true;
  if (ids.some((id) => /date/i.test(id))) return false;
  const label = field.label.trim();
  return /\bdisability\b/i.test(label) && /\bsignature\b/i.test(label) && !/\bdate\b/i.test(label);
}

/** Prefer the form field name (e.g. `eeo[disabilitySignature]`) so refusal reasons name the exact field. */
export function disabilitySignatureFieldName(field: ScrapedField): string {
  const matchedId = candidateIds(field).find((id) => DISABILITY_SIGNATURE_ID.test(id));
  if (matchedId) return matchedId;
  return field.label.trim() || "eeo[disabilitySignature]";
}

/** True when a disability choice field on this form was chosen from `answers.self_identification.disability`. */
export function hasProfileDisabilityChoice(
  actions: readonly FormFillAction[],
  fields: readonly ScrapedField[],
  verified?: ReadonlySet<string>,
): boolean {
  const disabilitySelectors = new Set(
    fields
      .filter((f) => CHOICE_TYPES.has(f.type) && selfIdCategoryOf(f.label) === "disability")
      .map((f) => f.selector),
  );
  return actions.some(
    (a) =>
      disabilitySelectors.has(a.selector) &&
      a.kind === "choose" &&
      a.why.startsWith(PROFILE_DISABILITY_PREFIX) &&
      (!verified || verified.has(a.selector)),
  );
}

/**
 * Fill a disability-signature input with `<full name> <YYYY-MM-DD>` only when the disability answer chosen
 * on the form came from the profile's own `answers.self_identification.disability`; otherwise ask/hand off
 * with the exact field named so nothing is invented or failed late at checkValidity().
 */
export function disabilitySignatureAction(
  field: ScrapedField,
  profile: ApplyProfile,
  disabilityChosenFromProfile: boolean,
  todayIso: string,
): FormFillAction {
  const fieldName = disabilitySignatureFieldName(field);
  const stated = profile.answers?.self_identification?.disability?.trim();
  const fullName = [profile.first_name, profile.last_name].filter((s) => s?.trim()).join(" ").trim();
  if (disabilityChosenFromProfile && stated && fullName) {
    return {
      selector: field.selector,
      label: fieldName,
      kind: "value",
      value: `${fullName} ${todayIso}`,
      confidence: 1,
      why: `${PROFILE_DISABILITY_PREFIX} signature`,
    };
  }
  const why = !stated
    ? `no ${PROFILE_DISABILITY_PREFIX} in the profile to sign ${fieldName}`
    : !disabilityChosenFromProfile
      ? `disability choice was not filled from ${PROFILE_DISABILITY_PREFIX}, so ${fieldName} was not signed`
      : `profile has no full name to sign ${fieldName}`;
  return {
    selector: field.selector,
    label: fieldName,
    kind: "ask",
    question: fieldName,
    required: field.required,
    fieldType: field.type,
    why,
  };
}
