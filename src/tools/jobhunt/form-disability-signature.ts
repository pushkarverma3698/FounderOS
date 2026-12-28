/**
 * FounderOS — Live-DOM sync for `eeo[disabilitySignature]` (T-137)
 * ================================================================
 * On Lever/Greenhouse-style CC-305 forms the disability-signature text input can start hidden or
 * non-required and become required only after `eeo[disability]` is selected. Kept separate from
 * pure `self-identification.ts` (no DOM) and from `form-required-guard.ts` (starred-label guard).
 */

import type { Page } from "playwright";
import type { ApplyProfile } from "./apply-profile.js";
import type { FormFillAction, ScrapedField } from "./form-brain.js";
import {
  DISABILITY_SIGNATURE_ID_PATTERN,
  disabilitySignatureAction,
  disabilitySignatureFieldName,
  hasProfileDisabilityChoice,
} from "./self-identification.js";

interface SignatureEl {
  readonly id: string;
  readonly name?: string;
  readonly tagName?: string;
  readonly required?: boolean;
  readonly disabled?: boolean;
  getAttribute(name: string): string | null;
  getBoundingClientRect(): { readonly width: number; readonly height: number };
  checkValidity?(): boolean;
}

interface SignatureDom {
  readonly document: {
    querySelector(s: string): { readonly textContent: string | null } | null;
    querySelectorAll(s: string): ArrayLike<SignatureEl>;
  };
  readonly CSS: { escape(ident: string): string };
}

interface LiveSignatureField {
  readonly selector: string;
  readonly name: string;
  readonly label: string;
  readonly type: "text" | "textarea";
  readonly isRequired: boolean;
  readonly isInvalid: boolean;
  readonly isVisible?: boolean;
}

async function probeLiveDisabilitySignatures(page: Page): Promise<LiveSignatureField[]> {
  return page
    .evaluate((pattern: string): LiveSignatureField[] => {
      const dom = globalThis as unknown as SignatureDom;
      const sigRe = new RegExp(pattern, "i");
      const out: LiveSignatureField[] = [];
      for (const e of Array.from(dom.document.querySelectorAll("input, textarea"))) {
        const rawType = (e.getAttribute("type") ?? (e.tagName === "TEXTAREA" ? "textarea" : "text")).toLowerCase();
        if (rawType !== "text" && rawType !== "textarea") continue;
        if (e.disabled) continue;
        const name = (e.name || e.getAttribute("name") || "").trim();
        const id = (e.id || "").trim();
        if (!sigRe.test(name) && !sigRe.test(id)) continue;
        const r = e.getBoundingClientRect();
        const isVisible = r.width > 0 && r.height > 0;
        const isRequired = Boolean(e.required) || e.getAttribute("aria-required") === "true";
        const isInvalid = Boolean(e.checkValidity && !e.checkValidity());
        if (isVisible ? !isRequired && !isInvalid : !isInvalid) continue;
        const selector = id
          ? `[id="${id.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`
          : `${(e.tagName ?? "INPUT").toLowerCase()}[name="${name.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"]`;
        const viaFor = id
          ? (dom.document.querySelector(`label[for="${dom.CSS.escape(id)}"]`)?.textContent ?? "").trim().replace(/\s+/g, " ")
          : "";
        const aria = (e.getAttribute("aria-label") ?? "").trim().replace(/\s+/g, " ");
        out.push({
          selector,
          name,
          label: viaFor || aria || name || id,
          type: rawType === "textarea" ? "textarea" : "text",
          isRequired: isRequired || isInvalid,
          isInvalid,
          isVisible,
        });
      }
      return out;
    }, DISABILITY_SIGNATURE_ID_PATTERN)
    // allow-failopen: unreadable DOM falls through to existing validity checks.
    .catch(() => [] as LiveSignatureField[]);
}

function hiddenSignatureAsk(
  scraped: ScrapedField,
  fieldName: string,
  selector: string,
  profile: ApplyProfile,
  canSign: boolean,
  todayIso: string,
): FormFillAction {
  return {
    selector,
    label: fieldName,
    kind: "ask",
    question: fieldName,
    required: true,
    fieldType: scraped.type,
    why: canSign
      ? `${fieldName} is required in the DOM while hidden — cannot fill safely`
      : disabilitySignatureAction(scraped, profile, false, todayIso).why,
  };
}

async function applyLiveSignatureHit(
  hit: LiveSignatureField,
  page: Page,
  nextFields: ScrapedField[],
  nextPlan: FormFillAction[],
  nextVerified: Set<string>,
  profile: ApplyProfile,
  canSign: boolean,
  typeInto: (page: Page, selector: string, value: string) => Promise<boolean>,
  todayIso: string,
): Promise<void> {
  const scraped: ScrapedField = {
    selector: hit.selector,
    ...(hit.name ? { name: hit.name } : {}),
    type: hit.type,
    label: hit.label,
    required: true,
  };
  const fieldName = disabilitySignatureFieldName(scraped);
  const idx = nextPlan.findIndex(
    (a) => a.selector === hit.selector || (hit.name !== "" && a.label === hit.name) || a.label === fieldName,
  );

  if (hit.isVisible === false) {
    const sel = idx >= 0 ? nextPlan[idx]!.selector : hit.selector;
    const ask = hiddenSignatureAsk(scraped, fieldName, sel, profile, canSign, todayIso);
    nextVerified.delete(hit.selector);
    if (idx >= 0) {
      nextVerified.delete(nextPlan[idx]!.selector);
      nextPlan[idx] = ask;
    } else {
      nextFields.push(scraped);
      nextPlan.push(ask);
    }
    return;
  }

  if (idx >= 0) {
    const existing = nextPlan[idx]!;
    if (existing.kind === "ask") {
      if (!existing.required || existing.label !== fieldName || existing.question !== fieldName) {
        nextPlan[idx] = { ...existing, label: fieldName, question: fieldName, required: true };
      }
      return;
    }
    if (existing.kind === "value" && hit.isInvalid) {
      // allow-failopen: failed fill leaves the selector unverified so summariseFormPlan blocks submit cleanly.
      const ok = await typeInto(page, existing.selector, existing.value).catch(() => false);
      if (ok) nextVerified.add(existing.selector);
      else nextVerified.delete(existing.selector);
    }
    return;
  }

  const action = disabilitySignatureAction(scraped, profile, canSign, todayIso);
  if (action.kind === "value") {
    // allow-failopen: failed fill leaves the selector unverified so summariseFormPlan blocks submit cleanly.
    const ok = await typeInto(page, action.selector, action.value).catch(() => false);
    if (ok) nextVerified.add(action.selector);
  }
  nextFields.push(scraped);
  nextPlan.push(action);
}

/**
 * Re-check `eeo[disabilitySignature]` in the live DOM after the fill plan runs.
 * Fills it only when visible and the disability choice came from `answers.self_identification.disability`;
 * otherwise records a required `ask` naming the exact field (including hidden `display:none` inputs that
 * still fail `form.checkValidity()`) so submit refuses cleanly before `checkValidity()`.
 */
export async function syncDisabilitySignature(
  page: Page,
  fields: readonly ScrapedField[],
  plan: readonly FormFillAction[],
  profile: ApplyProfile,
  verified: ReadonlySet<string>,
  typeInto: (page: Page, selector: string, value: string) => Promise<boolean>,
  todayIso: string = new Date().toISOString().slice(0, 10),
): Promise<{ readonly fields: ScrapedField[]; readonly plan: FormFillAction[]; readonly verified: Set<string> }> {
  const live = await probeLiveDisabilitySignatures(page);
  if (!Array.isArray(live) || live.length === 0) return { fields: [...fields], plan: [...plan], verified: new Set(verified) };

  const nextFields = [...fields];
  const nextPlan = [...plan];
  const nextVerified = new Set(verified);
  const canSign = hasProfileDisabilityChoice(nextPlan, nextFields, nextVerified);

  for (const hit of live) {
    await applyLiveSignatureHit(hit, page, nextFields, nextPlan, nextVerified, profile, canSign, typeInto, todayIso);
  }
  return { fields: nextFields, plan: nextPlan, verified: nextVerified };
}
