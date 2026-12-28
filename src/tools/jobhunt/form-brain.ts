/**
 * FounderOS — Pure Form Brain (Multi-ATS, Multi-Candidate)
 * ========================================================
 * Given the fields scraped from a live application page, the candidate's
 * `ApplyProfile`, and their `CandidateDossier`, decide what to type, choose,
 * attach, or ask the candidate on Telegram.
 *
 * PURE (`STANDARDS.md` §2): No DOM, no Playwright, no network, no LLM.
 */

import type { ApplyProfile, WorkAuthorization } from "./apply-profile.js";
import {
  explicitAnswerFor,
  lookupLearnedAnswer,
  matchChoiceOption,
  normalizeQuestionKey,
  storedAnswerConflict,
  type CandidateDossier,
} from "./candidate-dossier.js";
import { factSheetAction } from "./fact-sheet.js";
import {
  AUTHORIZATION_PHRASES,
  consentAction,
  experienceBucketAction,
  isEuCitizenshipOnly,
  locationChoiceAction,
  noticePeriodAction,
  SKILL_SCOPED,
  SPONSORSHIP_ASK_PHRASES,
} from "./form-answer-synonyms.js";
import { chooseSelfIdentification, disabilitySignatureAction, hasProfileDisabilityChoice, isDisabilitySignatureField } from "./self-identification.js";

export { summariseFormPlan, type FormPlanSummary, type UnansweredQuestion } from "./form-filled.js";

/** Minimum confidence score required to select a work-authorization option automatically. */
export const ELIGIBILITY_CONFIDENCE_FLOOR = 0.7;

export type ScrapedFieldKind =
  | "text" | "email" | "tel" | "number" | "textarea"
  | "file" | "checkbox" | "checkbox-group" | "radio-group" | "select" | "captcha";

export interface ScrapedField {
  readonly selector: string;
  readonly name?: string;
  readonly type: ScrapedFieldKind;
  readonly label: string;
  readonly required: boolean;
  readonly options?: readonly string[];
  readonly isConsent?: boolean;
  readonly isCaptcha?: boolean;
  /** T-94: the bot check is reCAPTCHA Enterprise running invisibly, with no visible challenge on the page. */
  readonly invisibleOnly?: boolean;
  /** T-122: visibility reported by the live DOM captcha probe ("unknown" when unreadable or absent). */
  readonly visibleChallenge?: "true" | "false" | "unknown";
  readonly isEligibility?: boolean;
}

export type FormFillAction =
  | { readonly selector: string; readonly label: string; readonly kind: "value"; readonly value: string; readonly confidence: number; readonly why: string }
  | { readonly selector: string; readonly label: string; readonly kind: "choose"; readonly fieldType: ScrapedFieldKind; readonly option: string; readonly confidence: number; readonly why: string }
  | { readonly selector: string; readonly label: string; readonly kind: "file"; readonly path: string; readonly confidence: number; readonly why: string }
  | { readonly selector: string; readonly label: string; readonly kind: "ask"; readonly question: string; readonly required: boolean; readonly fieldType: ScrapedFieldKind; readonly options?: readonly string[]; readonly why: string };

export interface RowApplicationFacts {
  readonly resumePath?: string;
  readonly coverLetterText?: string;
  readonly coverLetterPath?: string;
}

const LABEL_GROUPS: Readonly<Record<string, readonly string[]>> = {
  firstName: ["first name", "firstname", "voornaam", "given name", "forename"],
  lastName: ["last name", "lastname", "surname", "family name", "achternaam", "familienaam"],
  fullName: ["full name", "your name", "candidate name", "volledige naam", "uw naam", "je naam", "name"],
  email: ["email", "e mail", "mailadres"],
  phone: ["phone", "mobile", "telephone", "telefoon", "mobiel"],
  linkedin: ["linkedin"],
  website: ["website", "portfolio", "personal site"],
  coverLetter: ["cover letter", "motivation letter", "motivational letter", "motivatiebrief", "sollicitatiebrief"],
  resume: ["resume", "cv", "curriculum vitae", "lebenslauf"],
  location: ["location", "based in", "where are you based", "where will you be based", "current location", "address", "adres"],
  country: ["country", "country of residence", "woonland", "geboorteland"],
  currentCompany: ["current company", "current employer", "employer", "company name", "huidige werkgever", "bedrijf"],
  yearsExperience: ["years of experience", "years experience", "jaren ervaring"],
};

/** "Are you based in …?" is a yes/no question, not a place to type the candidate's city. */
const YES_NO_QUESTION_START = /^(?:are|do|does|did|have|has|is|can|could|will|would|should)\b/;

export function labelMatches(label: string, group: keyof typeof LABEL_GROUPS): boolean {
  const n = normalizeQuestionKey(label);
  if (!n) return false;
  if ((group === "location" || group === "country") && YES_NO_QUESTION_START.test(n)) return false;
  if (group === "location" && (n.includes("office") || n.includes("days a week") || n.includes("can you come"))) {
    return false;
  }
  if (group === "fullName") {
    return n === "name" || LABEL_GROUPS.fullName!.some((phrase) => phrase !== "name" && n.includes(phrase));
  }
  // A 2-letter phrase ("cv") must be a whole word: "recv" or "dvcv" is not a CV.
  return LABEL_GROUPS[group]!.some((phrase) => (phrase.length <= 2 ? ` ${n} `.includes(` ${phrase} `) : n.includes(phrase)));
}

const ELIGIBILITY_PHRASES: readonly string[] = [
  "right to work", "authorized to work", "authorised to work", "work authorization",
  "work authorisation", "visa sponsorship", "require sponsorship", "need sponsorship", "require a visa",
  "legally eligible", "legally authorized", "work permit", "werkvergunning", "tewerkstellingsvergunning",
];

export function isEligibilityField(field: ScrapedField): boolean {
  if (field.isEligibility) return true;
  const n = normalizeQuestionKey(field.label);
  if (ELIGIBILITY_PHRASES.some((p) => n.includes(p))) return true;
  return (field.options ?? []).some((opt) => {
    const normOpt = normalizeQuestionKey(opt);
    return ELIGIBILITY_PHRASES.some((p) => normOpt.includes(p));
  });
}

/** Score one option of a right-to-work question against the candidate's declared `WorkAuthorization`. */
export function scoreEligibilityOption(
  optionText: string,
  status: Exclude<WorkAuthorization, "unknown">,
  questionLabel: string = "",
): number {
  const o = normalizeQuestionKey(optionText);
  const q = normalizeQuestionKey(questionLabel);
  if (!o) return 0;

  const asksIfAuthorized = AUTHORIZATION_PHRASES.some((p) => q.includes(p));
  const asksIfSponsorshipNeeded = !q.includes("without") && SPONSORSHIP_ASK_PHRASES.some((p) => q.includes(p));
  const asksEuCitizen = isEuCitizenshipOnly(q);

  const optionSaysNeedsSponsor =
    /need.*sponsor|require.*sponsor|require.*visa|not authorized|no.*work permit|yes.*require.*sponsor/i.test(o);
  const optionSaysAuthorizedNoSponsor =
    /already authorized|authorized.*without.*sponsor|do not require.*sponsor|no sponsorship|eu citizen|valid.*permit/i.test(o);

  if (status === "requires-sponsorship") {
    if (optionSaysNeedsSponsor && !optionSaysAuthorizedNoSponsor) return 0.95;
    if (optionSaysAuthorizedNoSponsor) return 0.05;
    if (/^(?:yes|ja)$/.test(o)) return asksIfSponsorshipNeeded ? 0.9 : asksIfAuthorized || asksEuCitizen ? 0.1 : 0.3;
    if (/^(?:no|nee)$/.test(o)) return asksIfAuthorized || asksEuCitizen ? 0.9 : asksIfSponsorshipNeeded ? 0.1 : 0.3;
  } else {
    if (optionSaysAuthorizedNoSponsor && !optionSaysNeedsSponsor) return 0.95;
    if (optionSaysNeedsSponsor) return 0.05;
    if (/^(?:yes|ja)$/.test(o)) return asksIfAuthorized ? 0.9 : asksIfSponsorshipNeeded ? 0.1 : 0.3;
    if (/^(?:no|nee)$/.test(o)) return asksIfSponsorshipNeeded ? 0.9 : asksIfAuthorized ? 0.1 : 0.3;
  }
  return 0.2;
}

export function chooseEligibility(
  field: ScrapedField,
  profile: ApplyProfile,
  dossier?: CandidateDossier,
): Extract<FormFillAction, { kind: "choose" | "ask" | "value" }> {
  const label = field.label || "Work authorization question";
  const askFallback = (why: string): Extract<FormFillAction, { kind: "ask" }> => ({
    selector: field.selector, label, kind: "ask", question: label,
    required: field.required, fieldType: field.type, options: field.options, why,
  });

  const explicitBankAnswer = explicitAnswerFor(label, profile, dossier)?.value;

  if (explicitBankAnswer && field.options && field.options.length > 0) {
    const matched = matchChoiceOption(explicitBankAnswer, field.options);
    if (matched) {
      return {
        selector: field.selector, label, kind: "choose", fieldType: field.type,
        option: matched, confidence: 1, why: `explicitly answered in candidate question bank ("${matched}")`,
      };
    }
  }

  const status = profile.answers?.work_authorization;
  if (!status || status === "unknown") {
    return askFallback("apply-profile.json has no confirmed work_authorization — never guessed");
  }
  const q = normalizeQuestionKey(label);
  const euOnly = isEuCitizenshipOnly(q);
  // A partner/PR permit holder is authorized-no-sponsorship without EU citizenship: never guess Yes.
  if (euOnly && status !== "requires-sponsorship") {
    return askFallback(`work_authorization=${status} does not confirm EU citizenship — never guessed`);
  }
  if (!field.options || field.options.length === 0) {
    const yesNo = (value: "Yes" | "No", topic: string) => ({
      selector: field.selector, label, kind: "value" as const, value, confidence: 0.95,
      why: `work_authorization=${status} answered "${value}" to ${topic} question`,
    });
    if (YES_NO_QUESTION_START.test(q)) {
      if (euOnly) return yesNo("No", "EU citizenship");
      const asksAuth = AUTHORIZATION_PHRASES.some((p) => q.includes(p));
      const asksSponsor = !q.includes("without") && (SPONSORSHIP_ASK_PHRASES.some((p) => q.includes(p)) || q.includes("sponsorship"));
      if (asksAuth && !asksSponsor) return yesNo(status === "requires-sponsorship" ? "No" : "Yes", "work authorization");
      if (asksSponsor && !asksAuth) return yesNo(status === "requires-sponsorship" ? "Yes" : "No", "sponsorship");
    }
    return askFallback("no options to score — free-text legal statement is never typed automatically without an explicit question_bank entry");
  }

  const scored = field.options
    .map((option) => ({ option, score: scoreEligibilityOption(option, status, label) }))
    .sort((a, b) => b.score - a.score);

  const best = scored[0]!;
  const second = scored[1];
  const isAmbiguous = second !== undefined && best.score - second.score < 0.2;
  if (best.score < ELIGIBILITY_CONFIDENCE_FLOOR || isAmbiguous) {
    return askFallback(`best option "${best.option}" scored ${best.score.toFixed(2)} against work_authorization=${status}`);
  }

  return {
    selector: field.selector, label, kind: "choose", fieldType: field.type,
    option: best.option, confidence: best.score, why: `work_authorization=${status} matched "${best.option}"`,
  };
}

function textActionFor(field: ScrapedField, value: string | undefined, why: string): FormFillAction | null {
  const clean = value?.trim();
  if (!clean) return null;
  return { selector: field.selector, label: field.label || why, kind: "value", value: clean, confidence: 1, why };
}

/** A number input rejects words: keep a leading number, read "immediately"/"asap" as 0, otherwise ask. */
function fitToField(field: ScrapedField, action: FormFillAction): FormFillAction {
  if (field.type !== "number" || action.kind !== "value") return action;
  const lead = /^\s*(-?\d+(?:[.,]\d+)*)/.exec(action.value)?.[1];
  const num = lead && /^-?\d{1,3}(?:,\d{3})+$/.test(lead) ? lead.replace(/,/g, "") : lead?.replace(",", ".");
  const value = num ?? (/immediate|asap/i.test(action.value) ? "0" : undefined);
  if (value !== undefined) return { ...action, value };
  return {
    selector: field.selector, label: field.label, kind: "ask", question: field.label || "Number field",
    required: field.required, fieldType: field.type, why: `known answer "${action.value}" is not a number`,
  };
}

function matchStandardTextField(
  field: ScrapedField,
  profile: ApplyProfile,
  row: RowApplicationFacts,
): FormFillAction | null {
  if (labelMatches(field.label, "firstName")) return textActionFor(field, profile.first_name, "matched first-name field");
  if (labelMatches(field.label, "lastName")) return textActionFor(field, profile.last_name, "matched last-name field");
  if (labelMatches(field.label, "fullName") && !labelMatches(field.label, "firstName") && !labelMatches(field.label, "lastName")) {
    const full = [profile.first_name, profile.last_name].filter(Boolean).join(" ");
    return textActionFor(field, full || undefined, "matched full-name field");
  }
  if (labelMatches(field.label, "email")) return textActionFor(field, profile.email, "matched email field");
  if (labelMatches(field.label, "phone")) return textActionFor(field, profile.phone, "matched phone field");
  if (labelMatches(field.label, "linkedin")) return textActionFor(field, profile.linkedin, "matched LinkedIn field");
  if (labelMatches(field.label, "website")) return textActionFor(field, profile.website ?? profile.answers?.github, "matched website/portfolio field");
  if (labelMatches(field.label, "country")) {
    // No invented default: an unset country is asked, never guessed.
    return textActionFor(field, profile.answers?.location_country, "matched country field");
  }
  if (labelMatches(field.label, "location")) {
    const loc = [profile.answers?.location_city, profile.answers?.location_country].filter(Boolean).join(", ");
    return textActionFor(field, loc || undefined, "matched location field");
  }
  if (labelMatches(field.label, "currentCompany")) {
    // No invented default: an unset employer is asked, never guessed.
    return textActionFor(field, profile.answers?.current_company, "matched current company field");
  }
  if (labelMatches(field.label, "coverLetter")) return textActionFor(field, row.coverLetterText, "matched cover-letter text field");
  // "Years of experience with Go" is about one skill: the total is not its answer (the fact sheet holds skills).
  if (labelMatches(field.label, "yearsExperience") && (field.type === "text" || field.type === "number") && !SKILL_SCOPED.test(normalizeQuestionKey(field.label))) {
    const years = profile.answers?.years_experience;
    return textActionFor(field, years === undefined ? undefined : String(years), "matched years-of-experience field");
  }
  return null;
}

/** Build the complete deterministic fill plan for one scraped form. */
export function buildFormFillPlan(
  fields: readonly ScrapedField[],
  profile: ApplyProfile,
  row: RowApplicationFacts = {},
  dossier?: CandidateDossier,
  todayIso: string = new Date().toISOString().slice(0, 10),
): FormFillAction[] {
  const actions: FormFillAction[] = [];
  const canSignDisability = hasProfileDisabilityChoice(fields.flatMap((f) => chooseSelfIdentification(f, profile) ?? []), fields);

  for (const field of fields) {
    if (field.isCaptcha || field.type === "captcha") continue;

    const selfId = chooseSelfIdentification(field, profile) ?? (isDisabilitySignatureField(field) ? disabilitySignatureAction(field, profile, canSignDisability, todayIso) : null);
    if (selfId) {
      actions.push(selfId);
      continue;
    }

    const conflict = field.type === "file" ? null : storedAnswerConflict(field.label, profile, dossier);
    if (conflict) {
      actions.push({
        selector: field.selector, label: field.label, kind: "ask", question: field.label,
        required: field.required, fieldType: field.type, options: field.options, why: conflict,
      });
      continue;
    }

    if (isEligibilityField(field) || isEuCitizenshipOnly(normalizeQuestionKey(field.label))) {
      const explicitTextAnswer =
        field.type === "text" || field.type === "textarea" ? explicitAnswerFor(field.label, profile, dossier) : null;
      if (explicitTextAnswer) {
        actions.push({
          selector: field.selector, label: field.label || "Work authorization", kind: "value",
          value: explicitTextAnswer.value, confidence: 1, why: "explicitly answered in candidate question bank",
        });
      } else {
        actions.push(chooseEligibility(field, profile, dossier));
      }
      continue;
    }

    const consent = consentAction(field, profile, explicitAnswerFor(field.label, profile, dossier));
    if (consent) {
      actions.push(consent);
      continue;
    }

    if (field.type === "file") {
      const isCoverOnly = labelMatches(field.label, "coverLetter") && !labelMatches(field.label, "resume");
      if (isCoverOnly && row.coverLetterPath) {
        actions.push({
          selector: field.selector, label: field.label || "Cover letter upload", kind: "file",
          path: row.coverLetterPath, confidence: 1, why: "cover-letter file upload field",
        });
        continue;
      }
      if ((labelMatches(field.label, "resume") || field.label === "") && !isCoverOnly && row.resumePath) {
        actions.push({
          selector: field.selector, label: field.label || "Resume/CV", kind: "file",
          path: row.resumePath, confidence: 1, why: "resume/CV upload field",
        });
        continue;
      }
      actions.push({
        selector: field.selector, label: field.label || "File upload", kind: "ask",
        question: field.label || "This form asks for an additional file upload.", required: field.required,
        fieldType: field.type, why: "no matching file on hand for this upload field",
      });
      continue;
    }

    const isChoiceType = field.type === "checkbox-group" || field.type === "radio-group" || field.type === "select";
    if (!isChoiceType) {
      const explicit = explicitAnswerFor(field.label, profile, dossier);
      const direct = explicit
        ? textActionFor(field, explicit.value, explicit.source)
        : factSheetAction(field, profile) ?? noticePeriodAction(field, profile) ?? matchStandardTextField(field, profile, row);
      if (direct) {
        actions.push(fitToField(field, direct));
        continue;
      }
    }

    const bucket = isChoiceType && !explicitAnswerFor(field.label, profile, dossier)
      ? locationChoiceAction(field, profile, labelMatches(field.label, "location")) ??
        factSheetAction(field, profile) ??
        noticePeriodAction(field, profile) ??
        experienceBucketAction(field, profile, labelMatches(field.label, "yearsExperience"))
      : null;
    if (bucket) {
      actions.push(bucket);
      continue;
    }

    const learned = lookupLearnedAnswer(field.label, isChoiceType ? field.options : undefined, profile, dossier);
    if (learned) {
      actions.push(
        learned.kind === "choose"
          ? { selector: field.selector, label: field.label, kind: "choose", fieldType: field.type, option: learned.value, confidence: 0.95, why: learned.source }
          : fitToField(field, { selector: field.selector, label: field.label, kind: "value", value: learned.value, confidence: 0.95, why: learned.source }),
      );
      continue;
    }

    actions.push({
      selector: field.selector,
      label: field.label || `Unrecognised ${field.type} field`,
      kind: "ask",
      question: field.label || `Unrecognised ${field.type} field`,
      required: field.required,
      fieldType: field.type,
      options: field.options,
      why: "not yet in candidate dossier or question bank",
    });
  }

  return actions;
}
