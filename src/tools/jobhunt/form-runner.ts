/**
 * FounderOS — Headless Playwright Form Runner & Verifier
 * ======================================================
 * Drives a real ATS application form in headless Chromium:
 *   1. `prepareApplicationForm`: fills all known fields and captures a preview screenshot.
 *   2. `submitApplicationForm`: enforces `checkValidity()` (`ADR-018`), clicks submit, and captures proof.
 */

import { chromium, type Locator, type Page } from "playwright";
import { childLogger } from "../../infra/logger.js";
import type { ApplyProfile } from "./apply-profile.js";
import type { CandidateDossier } from "./candidate-dossier.js";
import { buildFormFillPlan, summariseFormPlan, type FormFillAction, type FormPlanSummary, type RowApplicationFacts, type ScrapedField } from "./form-brain.js";
import { emptyStarredFields } from "./form-required-guard.js";
import { syncDisabilitySignature } from "./form-disability-signature.js";
import { noFieldsReason } from "./form-smartrecruiters.js";
import { chooseComboboxOption, installEvaluateShim, typeIntoCombobox } from "./form-combobox.js";
import { classifyFormTarget, revealPlatformForm, scrapePageFields, type FormPlatform } from "./form-scraper.js";

import { fieldHoldsValue } from "./form-phone.js";
import { filesFirst, recheckTypedValues, settleOnceAfterUploads } from "./form-fill-guard.js";
import { checkPreSubmitBotCheck } from "./captcha-detect.js";
import { dismissCookieBanner } from "./cookie-banner.js";
import { describeCrashAfterClick, diagnoseDisabledSubmit } from "./form-submit-diagnose.js";
import { awaitSubmitOutcome, holdForEmailCode, SUBMIT_CONFIRM_TIMEOUT_MS } from "./held-submit.js";

const log = childLogger({ module: "jobhunt:form-runner" });
export const CONTROLLED_INPUT_SETTLE_MS = 600;
export { SUBMIT_CONFIRM_TIMEOUT_MS };
const NAV_BUTTON_EXCLUSIONS = ["header-tab-apply-button", "apply-button-nav"];

interface DomElement {
  readonly id: string; readonly value?: string; readonly textContent: string | null; readonly parentElement: DomElement | null;
  getAttribute(name: string): string | null; closest(selector: string): DomElement | null;
  querySelector(selector: string): DomElement | null; checkValidity?(): boolean;
}

interface DomGlobal {
  readonly document: { querySelector(s: string): DomElement | null; querySelectorAll(s: string): ArrayLike<DomElement> };
  readonly CSS: { escape(ident: string): string };
}

async function typeIntoField(page: Page, selector: string, value: string): Promise<boolean> {
  const locator = page.locator(selector).first();
  // allow-failopen: non-combobox returns null/"" and uses standard text input path.
  const role = await locator.getAttribute("role").catch(() => null);
  const isCombobox = role?.toLowerCase() === "combobox";

  if (isCombobox) return typeIntoCombobox(page, locator, value);

  await locator.fill(value, { timeout: 5_000 });
  await page.waitForTimeout(CONTROLLED_INPUT_SETTLE_MS);
  if (await fieldHoldsValue(locator, value)) return true;

  // allow-failopen: clearing before keystroke retry is best-effort.
  await locator.fill("", { timeout: 5_000 }).catch(() => undefined);
  await locator.pressSequentially(value, { delay: 20, timeout: 15_000 });
  await page.waitForTimeout(CONTROLLED_INPUT_SETTLE_MS);
  return fieldHoldsValue(locator, value);
}

/** Tick a checkbox/radio. Styled forms draw a 0px input behind its <label for>, which check() refuses. */
async function tickInput(input: Locator): Promise<boolean> {
  // allow-failopen: unreadable checked state reports false.
  const checked = (): Promise<boolean> => input.isChecked().catch(() => false);
  // allow-failopen: a zero-size input falls through to its label below.
  await input.check({ timeout: 3_000 }).catch(() => undefined);
  if (await checked()) return true;
  // allow-failopen: no id means no label[for]; the wrapping label is tried instead.
  const id = await input.getAttribute("id").catch(() => null);
  const label = id ? input.page().locator(`label[for="${id.replace(/["\\]/g, "\\$&")}"]`) : input.locator("xpath=ancestor::label[1]");
  // allow-failopen: no clickable label; the DOM click below still fires the change event.
  await label.first().click({ timeout: 3_000 }).catch(() => undefined);
  // allow-failopen: a detached input reports unchecked below.
  if (!(await checked())) await input.evaluate((el) => (el as unknown as { click(): void }).click()).catch(() => undefined);
  return checked();
}

async function chooseInField(
  page: Page,
  selector: string,
  fieldType: string,
  optionText: string,
): Promise<boolean> {
  if (fieldType === "select") {
    const selectLoc = page.locator(selector).first();
    // allow-failopen: a missing role means a native <select>, handled below.
    const role = await selectLoc.getAttribute("role").catch(() => null);
    if (role?.toLowerCase() === "combobox") return chooseComboboxOption(page, selectLoc, optionText);
    const selected = await selectLoc
      .selectOption({ label: optionText }, { timeout: 5_000 })
      .then((vals) => vals.length > 0)
      // allow-failopen: falls back to matching option value/text manually.
      .catch(() => false);
    return selected;
  }

  const inputs = page.locator(selector);
  const count = await inputs.count();
  // allow-failopen: an unreadable tag means no button group; the input loop below handles it.
  if (count > 0 && (await inputs.first().evaluate((el) => el.tagName).catch(() => "")) === "BUTTON") {
    // Ashby Yes/No buttons: exact text only, so "No" can never press "Yes"; React confirms with aria-pressed.
    const button = inputs.filter({ hasText: new RegExp(`^\\s*${optionText.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*$`, "i") });
    if ((await button.count()) !== 1) return false;
    await button.click({ timeout: 5_000 });
    return (await button.getAttribute("aria-pressed")) === "true";
  }
  if (count === 1 && fieldType === "checkbox") {
    return tickInput(inputs.first());
  }

  for (let i = 0; i < count; i++) {
    const input = inputs.nth(i);
    // allow-failopen: missing type attribute defaults to null and continues loop.
    const rawType = await input.getAttribute("type").catch(() => null);
    if (rawType?.toLowerCase() === "hidden") continue;
    const text = await input
      .evaluate((el) => {
        const dom = globalThis as unknown as DomGlobal;
        const inp = el as unknown as DomElement;
        if (inp.id) {
          const lbl = dom.document.querySelector(`label[for="${dom.CSS.escape(inp.id)}"]`);
          if (lbl?.textContent?.trim()) return lbl.textContent.trim().replace(/\s+/g, " ");
        }
        let n: DomElement | null = inp.parentElement;
        for (let d = 0; d < 5 && n; d++) {
          const t = n.textContent?.trim().replace(/\s+/g, " ") ?? "";
          if (t.length > 0 && t.length < 300) return t;
          n = n.parentElement;
        }
        return "";
      })
      // allow-failopen: unreadable option text continues loop.
      .catch(() => "");

    if (text.toLowerCase() === optionText.toLowerCase() || text.includes(optionText)) {
      return tickInput(input);
    }
  }
  return false;
}

export async function executeFormPlan(
  page: Page,
  actions: readonly FormFillAction[],
): Promise<ReadonlySet<string>> {
  await installEvaluateShim(page);
  const verified = new Set<string>();
  const settle = settleOnceAfterUploads(page, actions);
  for (const action of filesFirst(actions)) {
    if (action.kind === "ask") continue;
    await settle(action);
    try {
      let ok = false;
      if (action.kind === "value") {
        ok = await typeIntoField(page, action.selector, action.value);
      } else if (action.kind === "file") {
        await page.locator(action.selector).first().setInputFiles(action.path, { timeout: 10_000 });
        ok = true;
      } else if (action.kind === "choose") {
        ok = await chooseInField(page, action.selector, action.fieldType, action.option);
      }
      if (ok) verified.add(action.selector);
      else log.warn({ selector: action.selector, label: action.label }, "Fill action did not verify in DOM");
    } catch (err) {
      log.warn({ selector: action.selector, label: action.label, err: (err as Error).message }, "Fill action threw");
    }
  }
  await recheckTypedValues(page, actions, verified, (sel, v) => typeIntoField(page, sel, v));
  return verified;
}

async function findSubmitControl(page: Page): Promise<Locator | null> {
  const submitInputs = page.locator('button[type="submit"]:visible, input[type="submit"]:visible');
  const count = await submitInputs.count();
  for (let i = count - 1; i >= 0; i--) {
    const candidate = submitInputs.nth(i);
    // allow-failopen: missing testid is normal.
    const testId = await candidate.getAttribute("data-testid").catch(() => null);
    if (testId && NAV_BUTTON_EXCLUSIONS.includes(testId)) continue;
    return candidate;
  }
  const byText = page
    .locator('button:visible, a[role="button"]:visible')
    .filter({ hasText: /^(submit|submit application|send application|apply|verstuur|solliciteer)$/i });
  const textCount = await byText.count();
  if (textCount > 0) return byText.nth(textCount - 1);
  return null;
}

export async function checkFormValidity(page: Page): Promise<{ valid: boolean; invalidField?: string }> {
  return page
    .evaluate(() => {
      const dom = globalThis as unknown as DomGlobal;
      const forms = Array.from(dom.document.querySelectorAll("form"));
      for (const form of forms) {
        if (form.checkValidity && !form.checkValidity()) {
          // ":invalid" alone matches the enclosing <fieldset> first, which has no name (Recruitee, 2026-10-20).
          const invalid = form.querySelector("input:invalid, select:invalid, textarea:invalid");
          const labelledBy = (invalid?.getAttribute("aria-labelledby") ?? "").split(/\s+/).filter(Boolean)[0];
          const label =
            (invalid?.id ? dom.document.querySelector(`label[for="${dom.CSS.escape(invalid.id)}"]`)?.textContent : null) ||
            (labelledBy ? dom.document.querySelector(`#${dom.CSS.escape(labelledBy)}`)?.textContent : null) ||
            invalid?.getAttribute("aria-label") ||
            invalid?.getAttribute("name") ||
            invalid?.id ||
            "a required field";
          return { valid: false, invalidField: label.trim() };
        }
      }
      return { valid: true };
    })
    // allow-failopen: if the page has no <form> (e.g. Ashby), native checkValidity does not apply.
    .catch(() => ({ valid: true }));
}

export interface PreparedFormResult {
  readonly ok: true;
  readonly platform: FormPlatform;
  readonly targetUrl: string;
  readonly summary: FormPlanSummary;
  readonly screenshotPng: Buffer;
}

export interface FormFailureResult {
  readonly ok: false;
  readonly reason: string;
  readonly platform?: FormPlatform | null;
  readonly clicked?: false;
}

async function launchHeadlessBrowser() {
  // allow-failopen: falls back to system Chrome when Playwright's bundled shell is not installed.
  return chromium.launch({ headless: true }).catch(() => chromium.launch({ headless: true, channel: "chrome" }));
}

async function fillAndSummarise(page: Page, fields: readonly ScrapedField[], profile: ApplyProfile, row: RowApplicationFacts, dossier?: CandidateDossier): Promise<FormPlanSummary> {
  const rawPlan = buildFormFillPlan(fields, profile, row, dossier);
  const rawVerified = await executeFormPlan(page, rawPlan);
  const synced = await syncDisabilitySignature(page, fields, rawPlan, profile, rawVerified, typeIntoField);
  return summariseFormPlan(synced.plan, synced.fields, synced.verified);
}

/** Open the ATS page, fill known fields from profile + dossier, and return summary + preview PNG. */
export async function prepareApplicationForm(
  url: string,
  company: string,
  profile: ApplyProfile,
  row: RowApplicationFacts,
  dossier?: CandidateDossier,
): Promise<PreparedFormResult | FormFailureResult> {
  const check = classifyFormTarget(url, company);
  if (!check.supported) return { ok: false, reason: check.reason, platform: null };
  const targetUrl = check.targetUrl;
  const browser = await launchHeadlessBrowser();
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1600 } });
    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await revealPlatformForm(page, check.platform);

    const fields = await scrapePageFields(page, check.platform);
    if (fields.length === 0) {
      return {
        ok: false,
        reason: await noFieldsReason(page, check.platform),
        platform: check.platform,
      };
    }

    const summary = await fillAndSummarise(page, fields, profile, row, dossier);
    const screenshotPng = await page.screenshot({ fullPage: true, type: "png" });

    return {
      ok: true,
      platform: check.platform,
      targetUrl,
      summary,
      screenshotPng,
    };
  } catch (err) {
    return { ok: false, reason: (err as Error).message, platform: check.platform };
  } finally {
    await browser.close();
  }
}

export interface SubmittedFormResult {
  readonly ok: true;
  readonly platform: FormPlatform;
  readonly clicked: boolean;
  readonly confirmed: boolean;
  /** The form asked for the emailed code; the page is held open (held-submit.ts) for the founder to type it. */
  readonly codeNeeded?: boolean;
  readonly evidence: string;
  readonly afterScreenshotPng: Buffer;
}

/** Re-fill the form and click submit (enforces ADR-018 checkValidity and confirmation checks). */
export async function submitApplicationForm(
  url: string,
  company: string,
  profile: ApplyProfile,
  row: RowApplicationFacts,
  dossier?: CandidateDossier,
  rowId?: string,
  /** Fill and run every pre-submit check, then stop before the click (readiness checks; never sends). */
  dryRun = false,
): Promise<SubmittedFormResult | FormFailureResult> {
  const check = classifyFormTarget(url, company);
  if (!check.supported) return { ok: false, reason: check.reason, platform: null };

  const targetUrl = check.targetUrl;
  const browser = await launchHeadlessBrowser();
  let keepOpen = false;
  let clicked = false;
  try {
    const page = await browser.newPage({ viewport: { width: 1280, height: 1600 } });
    const dialog: { message: string | null } = { message: null };
    page.on("dialog", async (d) => {
      dialog.message = d.message();
      // allow-failopen: dismissing an alert dialog must not crash the submit watcher.
      await d.dismiss().catch(() => undefined);
    });

    await page.goto(targetUrl, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await revealPlatformForm(page, check.platform);

    const fields = await scrapePageFields(page, check.platform);
    if (fields.length === 0) {
      return { ok: false, reason: await noFieldsReason(page, check.platform), platform: check.platform };
    }

    const summary = await fillAndSummarise(page, fields, profile, row, dossier);

    if (summary.requiredUnanswered.length > 0) {
      const missing = summary.requiredUnanswered.map((u) => u.question).join("; ");
      return { ok: false, reason: `refusing to click submit while required fields are unanswered: ${missing}`, platform: check.platform };
    }

    const validity = await checkFormValidity(page);
    if (!validity.valid) {
      return { ok: false, reason: `form native validation failed on "${validity.invalidField}" — refusing to click submit (ADR-018)`, platform: check.platform };
    }

    const emptyStarred = await emptyStarredFields(page);
    if (emptyStarred.length > 0) {
      return { ok: false, reason: `refusing to click submit while required fields are empty: ${emptyStarred.join("; ")}`, platform: check.platform };
    }

    const button = await findSubmitControl(page);
    if (!button) return { ok: false, reason: "could not locate the submit button on this form", platform: check.platform };

    const disabledReason = await diagnoseDisabledSubmit(page, button);
    if (disabledReason) return { ok: false, reason: disabledReason, platform: check.platform };
    if (dryRun) {
      const png = await page.screenshot({ fullPage: true, type: "png" });
      return { ok: true, platform: check.platform, clicked: false, confirmed: false, evidence: "dry run: every check passed, Submit not clicked", afterScreenshotPng: png };
    }
    const urlBefore = page.url();
    await dismissCookieBanner(page); // its overlay intercepts the click (Nebius 2026-11-16, #1322)
    const botCheck = await checkPreSubmitBotCheck(page);
    if (botCheck !== "click") return { ok: false, clicked: false, reason: botCheck, platform: check.platform };
    await button.click({ timeout: 10_000 });
    clicked = true; // a real send may have gone out: later errors are unconfirmed, never failed (T-67)

    const outcome = await awaitSubmitOutcome(page, urlBefore, dialog, { watchForCode: rowId !== undefined });
    const afterScreenshotPng = await page.screenshot({ fullPage: true, type: "png" });
    if (outcome.kind === "code-needed" && rowId !== undefined) {
      holdForEmailCode(rowId, { page, browser, dialog, findSubmit: () => findSubmitControl(page) });
      keepOpen = true;
    }
    return {
      ok: true,
      platform: check.platform,
      clicked: true,
      confirmed: outcome.kind === "confirmed",
      ...(outcome.kind === "code-needed" ? { codeNeeded: true } : {}),
      evidence: outcome.evidence,
      afterScreenshotPng,
    };
  } catch (err) {
    if (clicked) {
      log.warn({ err: (err as Error).message }, "form-runner: error after the Submit click; reporting unconfirmed");
      const evidence = describeCrashAfterClick((err as Error).message);
      return { ok: true, platform: check.platform, clicked: true, confirmed: false, evidence, afterScreenshotPng: Buffer.alloc(0) };
    }
    return { ok: false, reason: (err as Error).message, platform: check.platform };
  } finally {
    if (!keepOpen) await browser.close();
  }
}
