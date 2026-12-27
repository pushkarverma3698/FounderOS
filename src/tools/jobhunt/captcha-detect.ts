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

export type CaptchaVisibility = "true" | "false" | "unknown";

export interface CaptchaProbeResult {
  readonly vendor: CaptchaVendor | null;
  readonly invisibleOnly: boolean;
  readonly visibleChallenge: CaptchaVisibility;
}

const VENDOR_BY_LABEL = new Map<string, CaptchaVendor>(
  (Object.entries(VENDOR_LABEL) as [CaptchaVendor, string][]).map(([slug, label]) => [label, slug]),
);

/** Reverse-map a VENDOR_LABEL string back to its vendor slug, or null when unnamed / custom. */
export function captchaVendorSlug(label: string): CaptchaVendor | null {
  return VENDOR_BY_LABEL.get(label) ?? null;
}

const VENDOR_PATTERNS: readonly (readonly [CaptchaVendor, RegExp])[] = [
  ["recaptcha-enterprise", /recaptcha\/enterprise/i],
  // "(?<!--)": a BEM layout class such as Greenhouse's "application--turnstile" is not Cloudflare Turnstile (T-122).
  ["turnstile", /challenges\.cloudflare\.com|(?<!--)turnstile/i],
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
/** Strip Recruitee's own hCaptcha wrapper id so UNKNOWN_BOT_CHECK_RE does not reject Recruitee forms (T-116). */
const RECRUITEE_HCAPTCHA_SLOT_RE = /\binput-captchatoken(?:-[a-z0-9-]+)?\b/gi;

/** T-116: default host allowlist when JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA_HOSTS is unset. */
export const DEFAULT_INVISIBLE_HCAPTCHA_HOSTS: readonly string[] = ["*.lever.co", "*.recruitee.com"];

export interface InvisibleOnlyOptions {
  /** T-116: treat hCaptcha with visibleChallenge=false as invisible-only when the flag is on (default off). */
  readonly hcaptchaAutosend?: boolean;
  /** T-117: treat a SmartRecruiters DataDome form with visibleChallenge=false (no visible iframe/interstitial/403) as invisible-only when on (default off). */
  readonly datadomeAutosend?: boolean;
  /** T-116: optional page URL used to enforce the host scope (*.lever.co, *.recruitee.com). */
  readonly url?: string;
  /** T-116: env override for host allowlist checks when `url` is supplied. */
  readonly env?: Readonly<Record<string, string | undefined>>;
}

/** T-94: JOBHUNT_AUTOSEND_INVISIBLE_RECAPTCHA=1|true lets an invisible-only reCAPTCHA Enterprise form auto-send. Default off. */
export function invisibleAutosendOn(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return /^(1|true)$/i.test((env.JOBHUNT_AUTOSEND_INVISIBLE_RECAPTCHA ?? "").trim());
}

/** T-116: JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA=1|true lets an invisible-only hCaptcha form auto-send on allowed hosts. Default off. */
export function invisibleHcaptchaAutosendOn(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return /^(1|true)$/i.test((env.JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA ?? "").trim());
}

/** T-117: DataDome interstitial path — always hands off even if hidden. */
const DATADOME_INTERSTITIAL_RE = /captcha-delivery\.com\/interstitial/i;
/** T-117: JOBHUNT_AUTOSEND_PASSIVE_DATADOME=1|true lets a SmartRecruiters form with a non-visible DataDome iframe auto-send. Default off. */
export function passiveDatadomeAutosendOn(env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return /^(1|true)$/i.test((env.JOBHUNT_AUTOSEND_PASSIVE_DATADOME ?? "").trim());
}
/** T-117: true when `url` is an http(s) URL on smartrecruiters.com or a subdomain. */
export function isDatadomeAutosendHostAllowed(url: string | null | undefined): boolean {
  try {
    const u = new URL((url ?? "").trim());
    const host = u.hostname.toLowerCase().replace(/\.$/, "");
    return (u.protocol === "https:" || u.protocol === "http:") && (host === "smartrecruiters.com" || host.endsWith(".smartrecruiters.com"));
  } catch { return false; }
}
/** T-117: true when both JOBHUNT_AUTOSEND_PASSIVE_DATADOME is on and `url` is a SmartRecruiters host. */
export function passiveDatadomeAllowedFor(url: string | null | undefined, env: Readonly<Record<string, string | undefined>> = process.env): boolean {
  return passiveDatadomeAutosendOn(env) && isDatadomeAutosendHostAllowed(url);
}

function parseHostPatterns(raw: string | undefined): readonly string[] {
  const source = raw === undefined ? DEFAULT_INVISIBLE_HCAPTCHA_HOSTS.join(",") : raw;
  return source
    .split(",")
    .map((p) => p.trim().toLowerCase().replace(/\.$/, ""))
    .filter(Boolean);
}

/** T-116: true when `url` is an http(s) URL whose hostname matches the allowed hCaptcha auto-send host patterns. */
export function isHcaptchaAutosendHostAllowed(
  url: string | null | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  let host: string;
  try {
    const parsed = new URL((url ?? "").trim());
    if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return false;
    host = parsed.hostname.toLowerCase().replace(/\.$/, "");
  } catch {
    return false;
  }
  if (!host) return false;
  return parseHostPatterns(env.JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA_HOSTS).some((pattern) => {
    if (pattern.startsWith("*.")) {
      const base = pattern.slice(2);
      if (!base || !base.includes(".")) return false;
      return host.length > base.length + 1 && host.endsWith(`.${base}`);
    }
    return host === pattern;
  });
}

/** T-116: true when both the hCaptcha invisible auto-send flag is on and `url` is on an allowed host. */
export function invisibleHcaptchaAllowedFor(
  url: string | null | undefined,
  env: Readonly<Record<string, string | undefined>> = process.env,
): boolean {
  return invisibleHcaptchaAutosendOn(env) && isHcaptchaAutosendHostAllowed(url, env);
}

/**
 * The only bot check is reCAPTCHA Enterprise running invisibly — or hCaptcha with no visible challenge when
 * `opts.hcaptchaAutosend` is true (T-116) — with no other vendor's loader or frame. Anything unproven hands off.
 */
export function captchaIsInvisibleOnly(facts: CaptchaDomFacts, opts: InvisibleOnlyOptions = {}): boolean {
  if (facts.visibleChallenge !== false) return false;
  // T-112: a bot-check ref no known vendor claims (Arkose, GeeTest, a custom captcha image) is unproven: hand off.
  if (facts.refs.some((r) => UNKNOWN_BOT_CHECK_RE.test(r.replace(RECRUITEE_HCAPTCHA_SLOT_RE, "")) && !/recaptcha/i.test(r) && captchaVendorOf(r) === null)) {
    return false;
  }
  const vendors = new Set(facts.refs.map(captchaVendorOf).filter((v): v is CaptchaVendor => v !== null));
  if (facts.enterpriseGlobal) vendors.add("recaptcha-enterprise");
  if (vendors.size !== 1) return false;
  if (vendors.has("recaptcha-enterprise")) return true;
  if (vendors.has("hcaptcha") && opts.hcaptchaAutosend === true) {
    return opts.url === undefined || isHcaptchaAutosendHostAllowed(opts.url, opts.env);
  }
  if (vendors.has("datadome") && opts.datadomeAutosend === true) {
    return !facts.refs.some((r) => DATADOME_INTERSTITIAL_RE.test(r)) && (opts.url === undefined || isDatadomeAutosendHostAllowed(opts.url));
  }
  return false;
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

/** The vendor, invisible-only verdict, and raw visibility fact from the live DOM (T-94, T-122). */
export async function probeCaptchaDetails(page: Page): Promise<CaptchaProbeResult> {
  // A banner can hold the vendor's loader back until the visitor chooses (Nebius, Turnstile): decline it first.
  await dismissCookieBanner(page);
  const first = await readOnceDetails(page);
  if (first.vendor && first.vendor !== "recaptcha-enterprise" && !(first.vendor === "datadome" && first.visibleChallenge !== "true")) return first;
  // A loader injected by script — or an enterprise.js widget mounting its size=invisible anchor — lands moments after load.
  await page.waitForTimeout(LATE_INJECT_MS).catch(() => undefined); // allow-failopen: a closed page just skips the wait.
  const second = await readOnceDetails(page);
  return second.vendor || !first.vendor ? second : first;
}

/** The vendor and whether it is invisible-only (T-94). */
export async function probeCaptcha(page: Page): Promise<{ readonly vendor: CaptchaVendor | null; readonly invisibleOnly: boolean }> {
  const { vendor, invisibleOnly } = await probeCaptchaDetails(page);
  return { vendor, invisibleOnly };
}

/** Wait between live DOM probes so script-injected loaders and enterprise.js invisible anchors can mount. */
export const LATE_INJECT_MS = 400;

/** Max wall-clock wait for the pre-submit bot-check probe: LATE_INJECT_MS plus 2 s (T-130). */
export const PRE_SUBMIT_PROBE_TIMEOUT_MS = LATE_INJECT_MS + 2_000;

export type PreSubmitBotCheckVerdict = "click" | string;

/**
 * Pure pre-submit bot-check gate (T-130): returns "click" only when the probe right before Submit found no
 * bot-check vendor, or only invisible vendors with visibleChallenge="false". Any visible challenge, unknown
 * visibility, non-invisible vendor, or probe error returns a hand-off reason naming the vendor.
 */
export function preSubmitBotCheckVerdict(probe: CaptchaProbeResult | null | undefined, error?: unknown): PreSubmitBotCheckVerdict {
  if (error !== undefined || !probe) {
    const why = error instanceof Error ? error.message : error !== undefined ? String(error) : "probe returned no result";
    return `refusing to click submit: bot-check probe failed (${why}); hand off (unknown)`;
  }
  if (probe.visibleChallenge === "false" && (probe.vendor === null || probe.invisibleOnly)) {
    return "click";
  }
  const label = probe.vendor ? VENDOR_LABEL[probe.vendor] : "unknown bot check";
  if (probe.visibleChallenge === "true") {
    return `refusing to click submit: visible ${label} challenge appeared before Submit [vendor=${probe.vendor ?? "unknown"}, visibleChallenge=true]`;
  }
  if (probe.visibleChallenge !== "false") {
    return `refusing to click submit: bot-check visibility is unknown for ${label} before Submit [vendor=${probe.vendor ?? "unknown"}, visibleChallenge=unknown]`;
  }
  return `refusing to click submit: ${label} is not invisible-only before Submit [vendor=${probe.vendor}, visibleChallenge=false]`;
}

/** Run the live-DOM bot-check probe right before Submit, bounded by PRE_SUBMIT_PROBE_TIMEOUT_MS (fail closed). */
export async function checkPreSubmitBotCheck(
  page: Page,
  probe: (page: Page) => Promise<CaptchaProbeResult> = probeCaptchaDetails,
  timeoutMs: number = PRE_SUBMIT_PROBE_TIMEOUT_MS,
): Promise<PreSubmitBotCheckVerdict> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      probe(page),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error(`timed out after ${timeoutMs}ms`)), timeoutMs);
      }),
    ]);
    return preSubmitBotCheckVerdict(result);
  } catch (err) {
    return preSubmitBotCheckVerdict(null, err);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export interface CaptchaFrameSnapshot {
  readonly src: string;
  readonly shown: boolean;
}

export interface CaptchaHostSnapshot {
  readonly isRecaptcha: boolean;
  readonly isTurnstile?: boolean;
  readonly dataSize: string;
  readonly hasInvisibleAnchor: boolean;
  readonly shown: boolean;
}

export interface CaptchaDomSnapshot {
  readonly refs: readonly string[];
  readonly enterpriseGlobal: boolean;
  readonly frames: readonly CaptchaFrameSnapshot[];
  readonly hosts: readonly CaptchaHostSnapshot[];
  /** T-117: page text indicates a 403 / block / interstitial page (only consulted when a DataDome ref is present). */
  readonly interstitial?: boolean;
}

/** True when a captcha host element is an invisible widget (data-size=invisible, or a JS-rendered invisible .g-recaptcha). */
export function isInvisibleCaptchaHost(host: CaptchaHostSnapshot): boolean {
  const size = host.dataSize.trim().toLowerCase();
  if (size === "invisible") return true;
  return size === "" && host.isRecaptcha && host.hasInvisibleAnchor;
}

/** Pure visibility classifier over a live-DOM snapshot: true when any non-invisible captcha frame or host is shown. */
export function hasVisibleCaptchaChallenge(snapshot: Pick<CaptchaDomSnapshot, "frames" | "hosts">): boolean {
  const visibleFrame = snapshot.frames.some((f) => !/size=invisible/i.test(f.src) && f.shown);
  const visibleHost = snapshot.hosts.some((h) => !isInvisibleCaptchaHost(h) && h.shown);
  return visibleFrame || visibleHost;
}

/**
 * True when a Turnstile script/ref is present and no Turnstile frame or host was observed, so a closed shadow root
 * or explicit `turnstile.render('#cf-box')` into a classless container could hide a visible widget (fail closed).
 */
function hasUnobservedTurnstile(snapshot: CaptchaDomSnapshot): boolean {
  if (!snapshot.refs.some((r) => captchaVendorOf(r) === "turnstile")) return false;
  const hasTurnstileFrame = snapshot.frames.some((f) => /challenges\.cloudflare\.com|turnstile/i.test(f.src));
  const hasTurnstileHost = snapshot.hosts.some((h) => h.isTurnstile === true);
  return !hasTurnstileFrame && !hasTurnstileHost;
}

/** Convert a raw live-DOM snapshot into CaptchaDomFacts for the vendor and invisible-only classifiers. */
export function domSnapshotToFacts(snapshot: CaptchaDomSnapshot): CaptchaDomFacts {
  const hasDatadome = snapshot.refs.some((r) => captchaVendorOf(r) === "datadome") || snapshot.frames.some((f) => captchaVendorOf(f.src) === "datadome");
  const isInterstitial = (snapshot.interstitial === true && hasDatadome) || snapshot.refs.some((r) => DATADOME_INTERSTITIAL_RE.test(r)) || snapshot.frames.some((f) => DATADOME_INTERSTITIAL_RE.test(f.src));
  const visible = hasVisibleCaptchaChallenge(snapshot) || isInterstitial;
  const visibleChallenge = visible ? true : hasUnobservedTurnstile(snapshot) ? undefined : false;
  return {
    refs: snapshot.refs,
    enterpriseGlobal: snapshot.enterpriseGlobal,
    ...(visibleChallenge === undefined ? {} : { visibleChallenge }),
  };
}

/** Runs in the page to collect raw captcha DOM facts (piercing open shadow roots). A string, not a function: no DOM types in tsconfig. */
export const CAPTCHA_READ_DOM = `(() => {
  const roots = [document];
  for (let i = 0; i < roots.length; i++) {
    const els = roots[i].querySelectorAll("*");
    for (const el of els) {
      if (el.shadowRoot && !roots.includes(el.shadowRoot)) roots.push(el.shadowRoot);
    }
  }
  const queryAll = (sel) => roots.flatMap((r) => Array.from(r.querySelectorAll(sel)));
  const refs = [];
  queryAll("script[src], iframe[src]").forEach((e) => refs.push(e.getAttribute("src") || ""));
  queryAll('[class*="turnstile" i], [class*="captcha" i], [data-sitekey], [id*="captcha" i]')
    .forEach((e) => refs.push((e.getAttribute("class") || "") + " " + e.id));
  const shown = (e) => {
    const r = e.getBoundingClientRect();
    if (r.width < 2 || r.height < 2 || r.bottom <= 0 || r.right <= 0) return false;
    for (let n = e; n; n = n.parentElement || (n.getRootNode && n.getRootNode().host) || null) {
      if (!n.tagName) continue;
      const st = getComputedStyle(n);
      if (st.display === "none" || st.visibility === "hidden" || Number(st.opacity) === 0) return false;
    }
    return true;
  };
  const frames = queryAll('iframe[src*="recaptcha" i], iframe[title*="recaptcha" i], iframe[src*="hcaptcha" i], iframe[title*="hcaptcha" i], iframe[src*="challenges.cloudflare.com" i], iframe[src*="turnstile" i], iframe[src*="captcha-delivery" i]')
    .map((f) => ({ src: f.getAttribute("src") || "", shown: shown(f) }));
  const hosts = queryAll(".g-recaptcha, .h-captcha, .cf-turnstile, [class*='turnstile' i], [data-sitekey]")
    .map((h) => ({
      isRecaptcha: h.classList.contains("g-recaptcha"),
      isTurnstile: h.classList.contains("cf-turnstile") || /(?<!--)turnstile/i.test(h.getAttribute("class") || "") || !!h.querySelector('iframe[src*="challenges.cloudflare.com" i], iframe[src*="turnstile" i]'),
      dataSize: (h.getAttribute("data-size") || "").toLowerCase(),
      hasInvisibleAnchor: !!h.querySelector('iframe[src*="recaptcha" i][src*="size=invisible" i]'),
      shown: shown(h),
    }));
  const interstitial = /^\\s*403\\b|403 forbidden|access denied|you have been blocked|verify you are (a )?human|unusual traffic/i.test((document.title || "") + " " + ((document.body && document.body.innerText) || "").slice(0, 600));
  return { refs, interstitial, enterpriseGlobal: !!(window.grecaptcha && window.grecaptcha.enterprise), frames, hosts };
})()`;

type RawDomRead = CaptchaDomSnapshot | CaptchaDomFacts;

function isDomSnapshot(raw: RawDomRead): raw is CaptchaDomSnapshot {
  return "frames" in raw && Array.isArray(raw.frames) && "hosts" in raw && Array.isArray(raw.hosts);
}

function visibilityOf(facts: CaptchaDomFacts | null): CaptchaVisibility {
  if (!facts || typeof facts.visibleChallenge !== "boolean") return "unknown";
  return facts.visibleChallenge ? "true" : "false";
}

async function readOnceDetails(page: Page): Promise<CaptchaProbeResult> {
  // allow-failopen: a failed probe (navigation mid-read) leaves the per-field result, which is what we had before.
  const raw = (await page.evaluate(CAPTCHA_READ_DOM).catch(() => null)) as RawDomRead | null;
  if (!raw) return { vendor: null, invisibleOnly: false, visibleChallenge: "unknown" };
  const facts = isDomSnapshot(raw) ? domSnapshotToFacts(raw) : raw;
  const url = typeof page.url === "function" ? page.url() : undefined;
  return {
    vendor: detectCaptchaVendor(facts),
    invisibleOnly: captchaIsInvisibleOnly(facts, { hcaptchaAutosend: url ? invisibleHcaptchaAllowedFor(url) : false, datadomeAutosend: url ? passiveDatadomeAllowedFor(url) : false }),
    visibleChallenge: visibilityOf(facts),
  };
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
