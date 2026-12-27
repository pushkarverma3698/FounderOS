/**
 * T-117: a SmartRecruiters form whose only bot-check ref is a captcha-delivery.com iframe that the probe
 * reads as not visible (visibleChallenge=false, the prod 2026-12-24 row) routes auto behind
 * JOBHUNT_AUTOSEND_PASSIVE_DATADOME (default off in code, on in scripts/apply-prod-env-overrides.sh).
 * A visible iframe, an interstitial, a 403 block page, visibleChallenge undefined/true, another host,
 * or a second vendor hands off.
 */
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CAPTCHA_READ_DOM,
  captchaIsInvisibleOnly,
  detectCaptchaVendor,
  domSnapshotToFacts,
  isDatadomeAutosendHostAllowed,
  passiveDatadomeAllowedFor,
  passiveDatadomeAutosendOn,
  preSubmitBotCheckVerdict,
  probeCaptchaDetails,
  VENDOR_LABEL,
  type CaptchaDomFacts,
  type CaptchaDomSnapshot,
} from "../../../src/tools/jobhunt/captcha-detect.js";
import { routeLane } from "../../../src/tools/jobhunt/apply-lane.js";
import { canAutoSend } from "../../../src/tools/jobhunt/auto-send-rules.js";
import { summariseFormPlan } from "../../../src/tools/jobhunt/form-filled.js";
import type { ScrapedField } from "../../../src/tools/jobhunt/form-brain.js";

const DD = "https://geo.captcha-delivery.com/captcha/?initialCid=AHrlq&hash=E5A9F";
const DD_INTERSTITIAL = "https://geo.captcha-delivery.com/interstitial/?initialCid=AHrlq";
const DD_TAG = "https://js.datadome.co/tags.js";
const HCAP = "https://js.hcaptcha.com/1/api.js";
const ENT = "https://www.google.com/recaptcha/enterprise.js?render=6Lc";
const TURNSTILE = "https://challenges.cloudflare.com/turnstile/v0/api.js";
const FRIENDLY = "https://cdn.friendlycaptcha.com/widget.js";
const SR = "https://jobs.smartrecruiters.com/Acme/123-dev";

describe("T-117: flag default and SmartRecruiters host scope", () => {
  it("JOBHUNT_AUTOSEND_PASSIVE_DATADOME defaults off and accepts only 1/true", () => {
    expect(passiveDatadomeAutosendOn({})).toBe(false);
    expect(passiveDatadomeAutosendOn({ JOBHUNT_AUTOSEND_PASSIVE_DATADOME: "" })).toBe(false);
    expect(passiveDatadomeAutosendOn({ JOBHUNT_AUTOSEND_PASSIVE_DATADOME: "0" })).toBe(false);
    expect(passiveDatadomeAutosendOn({ JOBHUNT_AUTOSEND_PASSIVE_DATADOME: "false" })).toBe(false);
    expect(passiveDatadomeAutosendOn({ JOBHUNT_AUTOSEND_PASSIVE_DATADOME: "off" })).toBe(false);
    expect(passiveDatadomeAutosendOn({ JOBHUNT_AUTOSEND_PASSIVE_DATADOME: "1" })).toBe(true);
    expect(passiveDatadomeAutosendOn({ JOBHUNT_AUTOSEND_PASSIVE_DATADOME: "true" })).toBe(true);
    expect(passiveDatadomeAutosendOn({ JOBHUNT_AUTOSEND_PASSIVE_DATADOME: " TRUE " })).toBe(true);
  });

  it.each<[string, boolean]>([
    [SR, true],
    ["https://careers.smartrecruiters.com/Acme/1", true],
    ["https://smartrecruiters.com/Acme/1", true],
    ["https://evilsmartrecruiters.com/x", false],
    ["https://smartrecruiters.com.evil.com/x", false],
    ["https://jobs.lever.co/acme/1", false],
    ["https://evil.com/?next=https://jobs.smartrecruiters.com/Acme/1", false],
    ["javascript:alert(1)", false],
    ["", false],
  ])("host scope %s -> %s", (url, expected) => {
    expect(isDatadomeAutosendHostAllowed(url)).toBe(expected);
  });

  it("passiveDatadomeAllowedFor requires both flag on and SmartRecruiters host", () => {
    expect(passiveDatadomeAllowedFor(SR, {})).toBe(false);
    expect(passiveDatadomeAllowedFor(SR, { JOBHUNT_AUTOSEND_PASSIVE_DATADOME: "1" })).toBe(true);
    expect(passiveDatadomeAllowedFor(SR, { JOBHUNT_AUTOSEND_PASSIVE_DATADOME: "true" })).toBe(true);
    expect(passiveDatadomeAllowedFor("https://jobs.lever.co/acme/1", { JOBHUNT_AUTOSEND_PASSIVE_DATADOME: "1" })).toBe(false);
  });
});

describe("T-117: captchaIsInvisibleOnly for DataDome (pure)", () => {
  it.each<[string, CaptchaDomFacts, { datadomeAutosend?: boolean; url?: string }, boolean]>([
    [
      "captcha-delivery ref + visibleChallenge=false + flag on on SmartRecruiters",
      { refs: [DD], enterpriseGlobal: false, visibleChallenge: false },
      { datadomeAutosend: true, url: SR },
      true,
    ],
    [
      "passive js.datadome.co tag + non-visible captcha-delivery ref + flag on",
      { refs: [DD_TAG, DD], enterpriseGlobal: false, visibleChallenge: false },
      { datadomeAutosend: true, url: SR },
      true,
    ],
    [
      "captcha-delivery ref + visibleChallenge=false + flag off",
      { refs: [DD], enterpriseGlobal: false, visibleChallenge: false },
      { datadomeAutosend: false, url: SR },
      false,
    ],
    [
      "captcha-delivery ref + visibleChallenge=false + opts omitted",
      { refs: [DD], enterpriseGlobal: false, visibleChallenge: false },
      {},
      false,
    ],
    [
      "captcha-delivery ref + visibleChallenge undefined + flag on",
      { refs: [DD], enterpriseGlobal: false },
      { datadomeAutosend: true, url: SR },
      false,
    ],
    [
      "captcha-delivery ref + visibleChallenge=true + flag on",
      { refs: [DD], enterpriseGlobal: false, visibleChallenge: true },
      { datadomeAutosend: true, url: SR },
      false,
    ],
    [
      "interstitial ref + visibleChallenge=false + flag on",
      { refs: [DD_INTERSTITIAL], enterpriseGlobal: false, visibleChallenge: false },
      { datadomeAutosend: true, url: SR },
      false,
    ],
    [
      "non-SmartRecruiters host + flag on",
      { refs: [DD], enterpriseGlobal: false, visibleChallenge: false },
      { datadomeAutosend: true, url: "https://jobs.lever.co/acme/1" },
      false,
    ],
    [
      "DataDome + hCaptcha + flag on",
      { refs: [DD, HCAP], enterpriseGlobal: false, visibleChallenge: false },
      { datadomeAutosend: true, url: SR },
      false,
    ],
    [
      "DataDome + reCAPTCHA Enterprise + flag on",
      { refs: [DD, ENT], enterpriseGlobal: false, visibleChallenge: false },
      { datadomeAutosend: true, url: SR },
      false,
    ],
    [
      "DataDome + enterpriseGlobal=true + flag on",
      { refs: [DD], enterpriseGlobal: true, visibleChallenge: false },
      { datadomeAutosend: true, url: SR },
      false,
    ],
    [
      "DataDome + Turnstile + flag on",
      { refs: [DD, TURNSTILE], enterpriseGlobal: false, visibleChallenge: false },
      { datadomeAutosend: true, url: SR },
      false,
    ],
    [
      "DataDome + Friendly Captcha + flag on",
      { refs: [DD, FRIENDLY], enterpriseGlobal: false, visibleChallenge: false },
      { datadomeAutosend: true, url: SR },
      false,
    ],
    [
      "DataDome + Arkose unknown bot check + flag on",
      { refs: [DD, "https://client-api.arkoselabs.com/v2/api.js"], enterpriseGlobal: false, visibleChallenge: false },
      { datadomeAutosend: true, url: SR },
      false,
    ],
  ])("%s -> %s", (_name, facts, opts, expected) => {
    expect(captchaIsInvisibleOnly(facts, opts)).toBe(expected);
  });
});

describe("T-117: domSnapshotToFacts for DataDome iframe, interstitial and 403 block page", () => {
  it("non-visible captcha-delivery iframe reads as visibleChallenge=false and routes auto with flag on", () => {
    const snap: CaptchaDomSnapshot = {
      refs: [DD],
      enterpriseGlobal: false,
      hosts: [],
      frames: [{ src: DD, shown: false }],
    };
    const facts = domSnapshotToFacts(snap);
    expect(detectCaptchaVendor(facts)).toBe("datadome");
    expect(facts.visibleChallenge).toBe(false);
    expect(captchaIsInvisibleOnly(facts, { datadomeAutosend: true, url: SR })).toBe(true);
    expect(captchaIsInvisibleOnly(facts, { datadomeAutosend: false, url: SR })).toBe(false);
  });

  it("visible captcha-delivery iframe reads as visibleChallenge=true and hands off", () => {
    const snap: CaptchaDomSnapshot = {
      refs: [DD],
      enterpriseGlobal: false,
      hosts: [],
      frames: [{ src: DD, shown: true }],
    };
    const facts = domSnapshotToFacts(snap);
    expect(facts.visibleChallenge).toBe(true);
    expect(captchaIsInvisibleOnly(facts, { datadomeAutosend: true, url: SR })).toBe(false);
  });

  it("interstitial captcha-delivery iframe (even when not shown) reads as visibleChallenge=true and hands off", () => {
    const snap: CaptchaDomSnapshot = {
      refs: [DD_INTERSTITIAL],
      enterpriseGlobal: false,
      hosts: [],
      frames: [{ src: DD_INTERSTITIAL, shown: false }],
    };
    const facts = domSnapshotToFacts(snap);
    expect(facts.visibleChallenge).toBe(true);
    expect(captchaIsInvisibleOnly(facts, { datadomeAutosend: true, url: SR })).toBe(false);
  });

  it("403 / block page (interstitial=true) with DataDome ref hands off", () => {
    const snap = {
      refs: [DD],
      enterpriseGlobal: false,
      hosts: [],
      frames: [{ src: DD, shown: false }],
      interstitial: true,
    } as CaptchaDomSnapshot;
    const facts = domSnapshotToFacts(snap);
    expect(facts.visibleChallenge).toBe(true);
    expect(captchaIsInvisibleOnly(facts, { datadomeAutosend: true, url: SR })).toBe(false);
  });

  it("interstitial=true without a DataDome ref never affects other pages", () => {
    const snap = {
      refs: ["https://boards.greenhouse.io/x.js"],
      enterpriseGlobal: false,
      hosts: [],
      frames: [],
      interstitial: true,
    } as CaptchaDomSnapshot;
    expect(domSnapshotToFacts(snap).visibleChallenge).toBe(false);
  });
});

describe("T-117: CAPTCHA_READ_DOM collects captcha-delivery iframes and detects block pages (no browser)", () => {
  interface FakeElSpec {
    readonly tag: "script" | "iframe" | "div";
    readonly id?: string;
    readonly attrs?: Readonly<Record<string, string>>;
    readonly rect?: { readonly width: number; readonly height: number; readonly bottom: number; readonly right: number };
    readonly style?: { readonly display?: string; readonly visibility?: string; readonly opacity?: string };
  }
  interface FakeEl {
    readonly tag: "script" | "iframe" | "div";
    readonly tagName: string;
    readonly id: string;
    readonly parentElement: FakeEl | null;
    readonly style: { readonly display: string; readonly visibility: string; readonly opacity: string };
    readonly classList: { contains(cls: string): boolean };
    getAttribute(name: string): string | null;
    getBoundingClientRect(): { readonly width: number; readonly height: number; readonly bottom: number; readonly right: number };
    querySelector(): null;
  }

  const matches = (el: FakeEl, sel: string): boolean => {
    if (sel === "*") return true;
    if (sel === "script[src], iframe[src]") return (el.tag === "script" || el.tag === "iframe") && el.getAttribute("src") !== null;
    if (sel.includes('[class*="turnstile" i], [class*="captcha" i]')) {
      return /turnstile|captcha/i.test(el.getAttribute("class") ?? "") || el.getAttribute("data-sitekey") !== null || /captcha/i.test(el.id);
    }
    if (sel.includes('iframe[src*="captcha-delivery" i]')) {
      return el.tag === "iframe" && /recaptcha|hcaptcha|challenges\.cloudflare\.com|turnstile|captcha-delivery/i.test(el.getAttribute("src") ?? "");
    }
    if (sel.startsWith(".g-recaptcha")) return false;
    return false;
  };

  const runReadDom = (els: readonly FakeElSpec[], title = "Apply — Acme", bodyText = "Full name Email Resume"): CaptchaDomSnapshot & { interstitial?: boolean } => {
    const built: FakeEl[] = els.map((spec) => {
      const attrs = spec.attrs ?? {};
      const rect = spec.rect ?? { width: 300, height: 200, bottom: 200, right: 300 };
      const style = {
        display: spec.style?.display ?? "block",
        visibility: spec.style?.visibility ?? "visible",
        opacity: spec.style?.opacity ?? "1",
      };
      return {
        tag: spec.tag,
        tagName: spec.tag.toUpperCase(),
        id: spec.id ?? "",
        parentElement: null,
        style,
        classList: { contains: () => false },
        getAttribute: (name) => attrs[name] ?? null,
        getBoundingClientRect: () => rect,
        querySelector: () => null,
      };
    });
    const document = {
      title,
      body: { innerText: bodyText },
      querySelectorAll: (sel: string) => built.filter((el) => matches(el, sel)),
    };
    return runInNewContext(CAPTCHA_READ_DOM, { document, window: {}, getComputedStyle: (el: FakeEl) => el.style }) as CaptchaDomSnapshot & { interstitial?: boolean };
  };

  it("collects captcha-delivery iframes with visibility state and flags 403 / block text", () => {
    expect(CAPTCHA_READ_DOM).toContain('iframe[src*="captcha-delivery" i]');

    const hidden = runReadDom([{ tag: "iframe", attrs: { src: DD }, style: { display: "none" } }]);
    expect(hidden.frames).toEqual([{ src: DD, shown: false }]);
    expect(hidden.interstitial).toBe(false);
    expect(domSnapshotToFacts(hidden).visibleChallenge).toBe(false);

    const visible = runReadDom([{ tag: "iframe", attrs: { src: DD } }]);
    expect(visible.frames).toEqual([{ src: DD, shown: true }]);
    expect(domSnapshotToFacts(visible).visibleChallenge).toBe(true);

    const blocked403 = runReadDom(
      [{ tag: "iframe", attrs: { src: DD }, style: { display: "none" } }],
      "403 Forbidden",
      "Access denied. You have been blocked.",
    );
    expect(blocked403.interstitial).toBe(true);
    expect(domSnapshotToFacts(blocked403).visibleChallenge).toBe(true);
  });
});

describe("T-117: probeCaptchaDetails, summariseFormPlan, routeLane, canAutoSend and pre-submit gate", () => {
  const prevFlag = process.env.JOBHUNT_AUTOSEND_PASSIVE_DATADOME;
  afterEach(() => {
    if (prevFlag === undefined) delete process.env.JOBHUNT_AUTOSEND_PASSIVE_DATADOME;
    else process.env.JOBHUNT_AUTOSEND_PASSIVE_DATADOME = prevFlag;
  });

  const makePage = (url: string, snaps: readonly CaptchaDomSnapshot[]) => {
    let i = 0;
    const waitForTimeout = vi.fn(async () => undefined);
    const page = {
      url: () => url,
      locator: () => ({ count: async () => 0, first: () => ({ count: async () => 0 }) }),
      waitForTimeout,
      evaluate: async () => snaps[Math.min(i++, snaps.length - 1)],
    } as unknown as Parameters<typeof probeCaptchaDetails>[0];
    return { page, waitForTimeout };
  };

  const hiddenSnap: CaptchaDomSnapshot = { refs: [DD], enterpriseGlobal: false, frames: [{ src: DD, shown: false }], hosts: [] };
  const visibleSnap: CaptchaDomSnapshot = { refs: [DD], enterpriseGlobal: false, frames: [{ src: DD, shown: true }], hosts: [] };

  it("probeCaptchaDetails honours flag, host scope, late-mounting visible iframe and fast-exits when visible", async () => {
    delete process.env.JOBHUNT_AUTOSEND_PASSIVE_DATADOME;
    expect(await probeCaptchaDetails(makePage(SR, [hiddenSnap, hiddenSnap]).page)).toEqual({
      vendor: "datadome",
      invisibleOnly: false,
      visibleChallenge: "false",
    });

    process.env.JOBHUNT_AUTOSEND_PASSIVE_DATADOME = "1";
    const ok = makePage(SR, [hiddenSnap, hiddenSnap]);
    expect(await probeCaptchaDetails(ok.page)).toEqual({
      vendor: "datadome",
      invisibleOnly: true,
      visibleChallenge: "false",
    });
    expect(ok.waitForTimeout).toHaveBeenCalledTimes(1);

    const lateVisible = makePage(SR, [hiddenSnap, visibleSnap]);
    expect(await probeCaptchaDetails(lateVisible.page)).toEqual({
      vendor: "datadome",
      invisibleOnly: false,
      visibleChallenge: "true",
    });

    const alreadyVisible = makePage(SR, [visibleSnap]);
    expect(await probeCaptchaDetails(alreadyVisible.page)).toEqual({
      vendor: "datadome",
      invisibleOnly: false,
      visibleChallenge: "true",
    });
    expect(alreadyVisible.waitForTimeout).not.toHaveBeenCalled();

    const otherHost = makePage("https://jobs.lever.co/acme/1", [hiddenSnap, hiddenSnap]);
    expect(await probeCaptchaDetails(otherHost.page)).toEqual({
      vendor: "datadome",
      invisibleOnly: false,
      visibleChallenge: "false",
    });
  });

  const emailField: ScrapedField = { selector: "#email", type: "email", label: "Email", required: true };
  const ddField = (invisibleOnly: boolean | undefined, visibleChallenge?: ScrapedField["visibleChallenge"]): ScrapedField => ({
    selector: 'iframe[src*="captcha-delivery"]',
    type: "captcha",
    label: VENDOR_LABEL.datadome,
    required: false,
    isCaptcha: true,
    ...(invisibleOnly === undefined ? {} : { invisibleOnly }),
    ...(visibleChallenge === undefined ? {} : { visibleChallenge }),
  });

  it("routes non-visible DataDome auto with flag on, hands off with suffix for flag off / visible / unknown", () => {
    const heldOff = summariseFormPlan([], [emailField, ddField(false, "false")], undefined, {
      invisibleAutosend: true,
      invisibleHcaptchaAutosend: true,
      passiveDatadomeAutosend: false,
    });
    expect(heldOff.hasCaptcha).toBe(true);
    expect(heldOff.captchaProbe).toEqual({ vendor: "datadome", visibleChallenge: "false", flagOn: false });
    const offLane = routeLane({ kind: "prepared", platform: "smartrecruiters", summary: { ...heldOff, filled: 3, total: 3, formFields: [] } });
    expect(offLane.lane).toBe("hand_off");
    expect(offLane.reason).toContain("[vendor=datadome, visibleChallenge=false, flag=off]");

    const visible = summariseFormPlan([], [emailField, ddField(false, "true")], undefined, {
      passiveDatadomeAutosend: true,
    });
    const visibleLane = routeLane({ kind: "prepared", platform: "smartrecruiters", summary: { ...visible, filled: 3, total: 3, formFields: [] } });
    expect(visibleLane.lane).toBe("hand_off");
    expect(visibleLane.reason).toContain("[vendor=datadome, visibleChallenge=true, flag=on]");

    const unknown = summariseFormPlan([], [emailField, ddField(false, undefined)], undefined, {
      passiveDatadomeAutosend: true,
    });
    const unknownLane = routeLane({ kind: "prepared", platform: "smartrecruiters", summary: { ...unknown, filled: 3, total: 3, formFields: [] } });
    expect(unknownLane.lane).toBe("hand_off");
    expect(unknownLane.reason).toContain("[vendor=datadome, visibleChallenge=unknown, flag=on]");

    const allowed = summariseFormPlan([], [emailField, ddField(true, "false")], undefined, {
      invisibleAutosend: false,
      invisibleHcaptchaAutosend: false,
      passiveDatadomeAutosend: true,
    });
    expect(allowed.hasCaptcha).toBe(false);
    expect(allowed.invisibleBotCheck).toBe("DataDome captcha");
    expect(allowed.readyToSubmit).toBe(true);
    const autoLane = routeLane({ kind: "prepared", platform: "smartrecruiters", summary: { ...allowed, filled: 3, total: 3, formFields: [] } });
    expect(autoLane.lane).toBe("auto");
    expect(autoLane.reason).toContain("only an invisible DataDome captcha (no visible challenge)");

    const decision = canAutoSend(
      { company: "Acme", url: SR },
      { ...autoLane, summary: { ...allowed, filled: 3, total: 3, formFields: [] } },
      { envOn: true, runtimeOn: true, dailyCap: 10, now: new Date("2026-12-27T08:00:00Z") },
      { sentToday: 0, recent: [] },
    );
    expect(decision).toEqual({ ok: true });
  });

  it("hands off when DataDome is mixed with reCAPTCHA Enterprise even if both flags are on", () => {
    const recaptchaField: ScrapedField = {
      selector: ".g-recaptcha",
      type: "captcha",
      label: VENDOR_LABEL["recaptcha-enterprise"],
      required: false,
      isCaptcha: true,
      invisibleOnly: true,
      visibleChallenge: "false",
    };
    const s = summariseFormPlan([], [emailField, ddField(true, "false"), recaptchaField], undefined, {
      invisibleAutosend: true,
      passiveDatadomeAutosend: true,
    });
    expect(s.hasCaptcha).toBe(true);
    expect(routeLane({ kind: "prepared", platform: "smartrecruiters", summary: { ...s, filled: 3, total: 3, formFields: [] } }).lane).toBe("hand_off");
  });

  it("preSubmitBotCheckVerdict clicks only for invisible-only DataDome with visibleChallenge=false", () => {
    expect(preSubmitBotCheckVerdict({ vendor: "datadome", invisibleOnly: true, visibleChallenge: "false" })).toBe("click");
    expect(preSubmitBotCheckVerdict({ vendor: "datadome", invisibleOnly: false, visibleChallenge: "false" })).not.toBe("click");
    expect(preSubmitBotCheckVerdict({ vendor: "datadome", invisibleOnly: false, visibleChallenge: "true" })).not.toBe("click");
    expect(preSubmitBotCheckVerdict({ vendor: "datadome", invisibleOnly: false, visibleChallenge: "unknown" })).not.toBe("click");
  });
});
