/**
 * Which bot-check vendor is on a form
 * ===================================
 * reCAPTCHA Enterprise (Greenhouse hosted boards, invisible) and Cloudflare Turnstile (Workable) drew no captcha
 * class or field name the per-field check could see, so those rows routed to `auto` and failed at Submit (#1322).
 * The classifier is pure (tests/unit/jobhunt/captcha-detect.test.ts); the probe reads the LIVE DOM, because
 * SmartRecruiters and others inject the loader by script after the page loads.
 *
 * Plain reCAPTCHA v2/v3 is not listed on purpose: it shows no challenge on most forms and a submit passes
 * (tests/unit/jobhunt/recruitee-hcaptcha.test.ts pins that).
 */

import type { Page } from "playwright";
import { dismissCookieBanner } from "./cookie-banner.js";

export type CaptchaVendor = "recaptcha-enterprise" | "turnstile" | "hcaptcha" | "friendly-captcha" | "datadome";

/** The word the lane reason and the hand-off panel show. Every label holds "captcha" or "Turnstile" (the Mac lease filter). */
export const VENDOR_LABEL: Readonly<Record<CaptchaVendor, string>> = {
  "recaptcha-enterprise": "reCAPTCHA Enterprise",
  turnstile: "Cloudflare Turnstile",
  hcaptcha: "hCaptcha",
  "friendly-captcha": "Friendly Captcha",
  datadome: "DataDome captcha",
};

const VENDOR_PATTERNS: readonly (readonly [CaptchaVendor, RegExp])[] = [
  ["recaptcha-enterprise", /recaptcha\/enterprise/i],
  ["turnstile", /challenges\.cloudflare\.com|turnstile/i],
  ["hcaptcha", /hcaptcha|h-captcha/i],
  ["friendly-captcha", /frc-captcha|friendlycaptcha|friendly-challenge/i],
  // SmartRecruiters apply app: geo.captcha-delivery.com challenge iframe (T-88). Not js.datadome.co/tags.js: that passive tag shows no challenge (T-89).
  ["datadome", /captcha-delivery\.com/i],
];

/** The vendor a script src, iframe src or widget class names, or null. */
export function captchaVendorOf(ref: string): CaptchaVendor | null {
  for (const [vendor, re] of VENDOR_PATTERNS) if (re.test(ref)) return vendor;
  return null;
}

export interface CaptchaDomFacts {
  /** Every script src, iframe src, and widget class / id found in the live DOM. */
  readonly refs: readonly string[];
  /** `window.grecaptcha.enterprise` exists: the Enterprise loader ran even when its tag is gone. */
  readonly enterpriseGlobal: boolean;
  /**
   * A challenge a person would have to solve is on screen (checkbox, image grid, hCaptcha...). Absent or true
   * means visible: only an explicit `false` lets a form count as invisible-only (T-94).
   */
  readonly visibleChallenge?: boolean;
}

/** A script, frame or widget that looks like a bot check, whatever the vendor (T-112). */
const UNKNOWN_BOT_CHECK_RE = /captcha|arkoselabs|funcaptcha|geetest|awswaf|perimeterx|px-cdn/i;

/** T-94: JOBHUNT_AUTOSEND_INVISIBLE_RECAPTCHA=1|true lets an invisible-only reCAPTCHA Enterprise form auto-send. Default off. */
export function invisibleAutosendOn(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return /^(1|true)$/i.test((env.JOBHUNT_AUTOSEND_INVISIBLE_RECAPTCHA ?? "").trim());
}

/**
 * The only bot check is reCAPTCHA Enterprise running invisibly: no other vendor's loader or frame, and the live DOM
 * showed no visible challenge. Anything unproven is "not invisible-only", so it hands off as before.
 */
export function captchaIsInvisibleOnly(facts: CaptchaDomFacts): boolean {
  if (facts.visibleChallenge !== false) return false;
  // T-112: a bot-check ref no known vendor claims (Arkose, GeeTest, a custom captcha image) is unproven: hand off.
  if (facts.refs.some((r) => UNKNOWN_BOT_CHECK_RE.test(r) && !/recaptcha/i.test(r) && captchaVendorOf(r) === null)) return false;
  const vendors = new Set(facts.refs.map(captchaVendorOf).filter((v): v is CaptchaVendor => v !== null));
  if (facts.enterpriseGlobal) vendors.add("recaptcha-enterprise");
  return vendors.size === 1 && vendors.has("recaptcha-enterprise");
}

export function detectCaptchaVendor(facts: CaptchaDomFacts): CaptchaVendor | null {
  for (const ref of facts.refs) {
    const v = captchaVendorOf(ref);
    if (v) return v;
  }
  return facts.enterpriseGlobal ? "recaptcha-enterprise" : null;
}

/** Read the live DOM of the page and name the bot-check vendor on it, or null. */
export async function probeCaptchaVendor(page: Page): Promise<CaptchaVendor | null> {
  return (await probeCaptcha(page)).vendor;
}

/** The vendor and whether it is invisible-only (T-94). */
export async function probeCaptcha(page: Page): Promise<{ readonly vendor: CaptchaVendor | null; readonly invisibleOnly: boolean }> {
  // A banner can hold the vendor's loader back until the visitor chooses (Nebius, Turnstile): decline it first.
  await dismissCookieBanner(page);
  const first = await readOnce(page);
  if (first.vendor) return first;
  // A loader injected by script lands moments after load: look once more before calling the form clean.
  await page.waitForTimeout(LATE_INJECT_MS).catch(() => undefined); // allow-failopen: a closed page just skips the wait.
  return readOnce(page);
}

const LATE_INJECT_MS = 400;

/** Runs in the page. A string, not a function: this project's TS config has no DOM types. */
const READ_DOM = `(() => {
  const refs = [];
  document.querySelectorAll("script[src], iframe[src]").forEach((e) => refs.push(e.getAttribute("src") || ""));
  document.querySelectorAll('[class*="turnstile" i], [class*="captcha" i], [data-sitekey], [id*="captcha" i]')
    .forEach((e) => refs.push((e.getAttribute("class") || "") + " " + e.id));
  // A reCAPTCHA frame counts as a visible challenge only when a person can see it: invisible mode keeps its bframe
  // off screen / hidden, and its anchor says size=invisible. A visible widget host (.g-recaptcha without size=invisible) counts too.
  const shown = (e) => {
    const r = e.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.bottom <= 0 || r.right <= 0) return false;
    for (let n = e; n; n = n.parentElement) {
      const st = getComputedStyle(n);
      if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return false;
    }
    return true;
  };
  const frames = Array.from(document.querySelectorAll('iframe[src*="recaptcha" i], iframe[title*="recaptcha" i]'));
  const visibleFrame = frames.some((f) => !/size=invisible/i.test(f.getAttribute("src") || "") && shown(f));
  const visibleHost = Array.from(document.querySelectorAll(".g-recaptcha, .h-captcha, .cf-turnstile, [class*='turnstile' i]"))
    .some((h) => (h.getAttribute("data-size") || "").toLowerCase() !== "invisible" && shown(h));
  return { refs, enterpriseGlobal: !!(window.grecaptcha && window.grecaptcha.enterprise), visibleChallenge: visibleFrame || visibleHost };
})()`;

async function readOnce(page: Page): Promise<{ vendor: CaptchaVendor | null; invisibleOnly: boolean }> {
  // allow-failopen: a failed probe (navigation mid-read) leaves the per-field result, which is what we had before.
  const facts = (await page.evaluate(READ_DOM).catch(() => null)) as CaptchaDomFacts | null;
  return facts ? { vendor: detectCaptchaVendor(facts), invisibleOnly: captchaIsInvisibleOnly(facts) } : { vendor: null, invisibleOnly: false };
}

/** A visible challenge widget, its loader, or its token field (Recruitee). Invisible plain reCAPTCHA (size=invisible) is left out: it shows no challenge. */
export const CAPTCHA_WIDGET = [
  'iframe[title*="captcha" i]:not([src*="size=invisible"])',
  'iframe[src*="hcaptcha" i]',
  'iframe[src*="turnstile" i]',
  "script#hcaptcha-api-script-id",
  'script[src*="hcaptcha" i]',
  '[id^="input-captchaToken"]',
  'input[name="captchaToken"]',
].join(", ");
