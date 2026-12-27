/**
 * T-116: a form whose only bot check is hCaptcha with visibleChallenge=false may auto-send on
 * *.lever.co and *.recruitee.com when JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA is on (default off).
 * A visible challenge, unknown visibility, disallowed host, or second vendor hands off.
 */
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  CAPTCHA_READ_DOM,
  captchaIsInvisibleOnly,
  DEFAULT_INVISIBLE_HCAPTCHA_HOSTS,
  detectCaptchaVendor,
  domSnapshotToFacts,
  invisibleHcaptchaAllowedFor,
  invisibleHcaptchaAutosendOn,
  isHcaptchaAutosendHostAllowed,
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

const HCAP = "https://js.hcaptcha.com/1/api.js";
const ENT = "https://www.google.com/recaptcha/enterprise.js?render=6Lc";
const TURNSTILE = "https://challenges.cloudflare.com/turnstile/v0/api.js";
const FRIENDLY = "https://cdn.friendlycaptcha.com/widget.js";
const DATADOME = "https://geo.captcha-delivery.com/captcha/?x=1";

describe("T-116: captchaIsInvisibleOnly for hCaptcha (table-driven, pure)", () => {
  it.each<[string, CaptchaDomFacts, boolean, boolean]>([
    [
      "hCaptcha script + visibleChallenge=false, flag on",
      { refs: [HCAP], enterpriseGlobal: false, visibleChallenge: false },
      true,
      true,
    ],
    [
      "hCaptcha script + visibleChallenge=false, flag off",
      { refs: [HCAP], enterpriseGlobal: false, visibleChallenge: false },
      false,
      false,
    ],
    [
      "Recruitee hCaptcha script + input-captchaToken wrapper + visibleChallenge=false, flag on",
      { refs: [HCAP, " input-captchaToken-4f2a"], enterpriseGlobal: false, visibleChallenge: false },
      true,
      true,
    ],
    [
      "Recruitee hCaptcha script + input-captchaToken wrapper + visibleChallenge=false, flag off",
      { refs: [HCAP, " input-captchaToken-4f2a"], enterpriseGlobal: false, visibleChallenge: false },
      false,
      false,
    ],
    [
      "h-captcha class + visibleChallenge=false, flag on",
      { refs: ["h-captcha"], enterpriseGlobal: false, visibleChallenge: false },
      true,
      true,
    ],
    [
      "hcaptcha-api-script-id + visibleChallenge=false, flag on",
      { refs: ["hcaptcha-api-script-id"], enterpriseGlobal: false, visibleChallenge: false },
      true,
      true,
    ],
    [
      "Recruitee input-captchaToken alone without hCaptcha ref, flag on",
      { refs: [" input-captchaToken-4f2a"], enterpriseGlobal: false, visibleChallenge: false },
      true,
      false,
    ],
    [
      "hCaptcha + visibleChallenge=true, flag on",
      { refs: [HCAP], enterpriseGlobal: false, visibleChallenge: true },
      true,
      false,
    ],
    [
      "hCaptcha + visibleChallenge=true, flag off",
      { refs: [HCAP], enterpriseGlobal: false, visibleChallenge: true },
      false,
      false,
    ],
    [
      "hCaptcha + visibleChallenge undefined (unknown), flag on",
      { refs: [HCAP], enterpriseGlobal: false },
      true,
      false,
    ],
    [
      "hCaptcha + visibleChallenge undefined (unknown), flag off",
      { refs: [HCAP], enterpriseGlobal: false },
      false,
      false,
    ],
    [
      "hCaptcha + reCAPTCHA Enterprise ref, flag on",
      { refs: [HCAP, ENT], enterpriseGlobal: false, visibleChallenge: false },
      true,
      false,
    ],
    [
      "hCaptcha + enterpriseGlobal=true, flag on",
      { refs: [HCAP], enterpriseGlobal: true, visibleChallenge: false },
      true,
      false,
    ],
    [
      "hCaptcha + Turnstile, flag on",
      { refs: [HCAP, TURNSTILE], enterpriseGlobal: false, visibleChallenge: false },
      true,
      false,
    ],
    [
      "hCaptcha + Friendly Captcha, flag on",
      { refs: [HCAP, FRIENDLY], enterpriseGlobal: false, visibleChallenge: false },
      true,
      false,
    ],
    [
      "hCaptcha + DataDome, flag on",
      { refs: [HCAP, DATADOME], enterpriseGlobal: false, visibleChallenge: false },
      true,
      false,
    ],
    [
      "hCaptcha + Arkose unknown bot check, flag on",
      { refs: [HCAP, "https://client-api.arkoselabs.com/v2/api.js"], enterpriseGlobal: false, visibleChallenge: false },
      true,
      false,
    ],
    [
      "hCaptcha + GeeTest unknown bot check, flag on",
      { refs: [HCAP, "https://static.geetest.com/v4/gt4.js"], enterpriseGlobal: false, visibleChallenge: false },
      true,
      false,
    ],
    [
      "hCaptcha + custom captcha class next to input-captchaToken, flag on",
      { refs: [HCAP, "custom-captcha input-captchaToken-4f2a"], enterpriseGlobal: false, visibleChallenge: false },
      true,
      false,
    ],
  ])("%s -> %s", (_name, facts, hcaptchaAutosend, expected) => {
    expect(captchaIsInvisibleOnly(facts, { hcaptchaAutosend })).toBe(expected);
  });

  it("defaults off when options are omitted", () => {
    expect(captchaIsInvisibleOnly({ refs: [HCAP], enterpriseGlobal: false, visibleChallenge: false })).toBe(false);
  });

  it("enforces host scope when url is provided", () => {
    const facts: CaptchaDomFacts = { refs: [HCAP], enterpriseGlobal: false, visibleChallenge: false };
    expect(captchaIsInvisibleOnly(facts, { hcaptchaAutosend: true, url: "https://jobs.lever.co/acme/123" })).toBe(true);
    expect(captchaIsInvisibleOnly(facts, { hcaptchaAutosend: true, url: "https://futurewhiz.recruitee.com/o/role/c/new" })).toBe(true);
    expect(captchaIsInvisibleOnly(facts, { hcaptchaAutosend: true, url: "https://dpgmedia.nl/jobs/123" })).toBe(false);
    expect(captchaIsInvisibleOnly(facts, { hcaptchaAutosend: true, url: "https://jobs.tsg.careers/123" })).toBe(false);
    expect(captchaIsInvisibleOnly(facts, { hcaptchaAutosend: true, url: "https://surfly.com/careers" })).toBe(false);
  });
});

describe("T-116: flag default and host scope", () => {
  it("JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA defaults off and accepts only 1/true", () => {
    expect(invisibleHcaptchaAutosendOn({})).toBe(false);
    expect(invisibleHcaptchaAutosendOn({ JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA: "" })).toBe(false);
    expect(invisibleHcaptchaAutosendOn({ JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA: "0" })).toBe(false);
    expect(invisibleHcaptchaAutosendOn({ JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA: "false" })).toBe(false);
    expect(invisibleHcaptchaAutosendOn({ JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA: "off" })).toBe(false);
    expect(invisibleHcaptchaAutosendOn({ JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA: "1" })).toBe(true);
    expect(invisibleHcaptchaAutosendOn({ JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA: "true" })).toBe(true);
    expect(invisibleHcaptchaAutosendOn({ JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA: " TRUE " })).toBe(true);
  });

  it("default host allowlist is strictly *.lever.co and *.recruitee.com", () => {
    expect(DEFAULT_INVISIBLE_HCAPTCHA_HOSTS).toEqual(["*.lever.co", "*.recruitee.com"]);
  });

  it.each<[string, boolean]>([
    ["https://jobs.lever.co/acme/role-1", true],
    ["https://jobs.eu.lever.co/acme/role-1", true],
    ["https://futurewhiz.recruitee.com/o/role/c/new", true],
    ["https://athora.recruitee.com/o/role/c/new", true],
    ["https://lever.co/acme/role-1", false],
    ["https://recruitee.com/o/role/c/new", false],
    ["https://dpgmedia.nl/jobs/123", false],
    ["https://jobs.tsg.careers/123", false],
    ["https://surfly.com/careers", false],
    ["https://fakelever.co/acme/role-1", false],
    ["https://my-recruitee.com/o/role/c/new", false],
    ["https://lever.co.evil.com/acme/role-1", false],
    ["https://evil.com/?next=https://jobs.lever.co/acme/role-1", false],
    ["https://.lever.co/acme/role-1", false],
    ["javascript:alert(1)", false],
    ["about:blank", false],
    ["", false],
  ])("host scope %s -> %s", (url, expected) => {
    expect(isHcaptchaAutosendHostAllowed(url, {})).toBe(expected);
  });

  it("explicit empty or overly broad JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA_HOSTS fails closed", () => {
    expect(isHcaptchaAutosendHostAllowed("https://jobs.lever.co/acme/1", { JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA_HOSTS: "" })).toBe(false);
    expect(isHcaptchaAutosendHostAllowed("https://jobs.lever.co/acme/1", { JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA_HOSTS: "   " })).toBe(false);
    expect(isHcaptchaAutosendHostAllowed("https://jobs.lever.co/acme/1", { JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA_HOSTS: "*" })).toBe(false);
    expect(isHcaptchaAutosendHostAllowed("https://dpgmedia.nl/jobs/1", { JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA_HOSTS: "*.nl" })).toBe(false);
  });

  it("invisibleHcaptchaAllowedFor requires both flag on and host allowed", () => {
    expect(invisibleHcaptchaAllowedFor("https://jobs.lever.co/acme/1", {})).toBe(false);
    expect(invisibleHcaptchaAllowedFor("https://jobs.lever.co/acme/1", { JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA: "1" })).toBe(true);
    expect(invisibleHcaptchaAllowedFor("https://futurewhiz.recruitee.com/o/r/c/new", { JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA: "true" })).toBe(true);
    expect(invisibleHcaptchaAllowedFor("https://dpgmedia.nl/jobs/1", { JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA: "1" })).toBe(false);
  });
});

describe("T-116: hCaptcha iframe visibility in CAPTCHA_READ_DOM (no browser)", () => {
  interface FakeElSpec {
    readonly tag: "script" | "iframe" | "div";
    readonly id?: string;
    readonly attrs?: Readonly<Record<string, string>>;
    readonly rect?: { readonly width: number; readonly height: number; readonly bottom: number; readonly right: number };
    readonly style?: { readonly display?: string; readonly visibility?: string; readonly opacity?: string };
    readonly children?: readonly FakeElSpec[];
  }
  interface FakeEl {
    readonly tag: "script" | "iframe" | "div";
    readonly tagName: string;
    readonly id: string;
    readonly parentElement: FakeEl | null;
    readonly style: { readonly display: string; readonly visibility: string; readonly opacity: string };
    readonly children: FakeEl[];
    readonly classList: { contains(cls: string): boolean };
    getAttribute(name: string): string | null;
    getBoundingClientRect(): { readonly width: number; readonly height: number; readonly bottom: number; readonly right: number };
    querySelector(sel: string): FakeEl | null;
  }

  const matches = (el: FakeEl, sel: string): boolean => {
    if (sel === "*") return true;
    if (sel === "script[src], iframe[src]") return (el.tag === "script" || el.tag === "iframe") && el.getAttribute("src") !== null;
    if (sel === '[class*="turnstile" i], [class*="captcha" i], [data-sitekey], [id*="captcha" i]') {
      return /turnstile|captcha/i.test(el.getAttribute("class") ?? "") || el.getAttribute("data-sitekey") !== null || /captcha/i.test(el.id);
    }
    if (sel.includes('iframe[src*="recaptcha" i]')) {
      const src = el.getAttribute("src") ?? "";
      const title = el.getAttribute("title") ?? "";
      return el.tag === "iframe" && /recaptcha|hcaptcha/i.test(`${src} ${title}`);
    }
    if (sel === ".g-recaptcha, .h-captcha, .cf-turnstile, [class*='turnstile' i], [data-sitekey]") {
      return (
        el.classList.contains("g-recaptcha") ||
        el.classList.contains("h-captcha") ||
        el.classList.contains("cf-turnstile") ||
        /turnstile/i.test(el.getAttribute("class") ?? "") ||
        el.getAttribute("data-sitekey") !== null
      );
    }
    if (sel === 'iframe[src*="challenges.cloudflare.com" i], iframe[src*="turnstile" i]') {
      return el.tag === "iframe" && /challenges\.cloudflare\.com|turnstile/i.test(el.getAttribute("src") ?? "");
    }
    if (sel === 'iframe[src*="recaptcha" i][src*="size=invisible" i]') {
      const src = el.getAttribute("src") ?? "";
      return el.tag === "iframe" && /recaptcha/i.test(src) && /size=invisible/i.test(src);
    }
    throw new Error(`Unexpected selector in CAPTCHA_READ_DOM test: ${sel}`);
  };

  const runReadDom = (roots: readonly FakeElSpec[]): CaptchaDomSnapshot => {
    const all: FakeEl[] = [];
    const build = (spec: FakeElSpec, parentElement: FakeEl | null): FakeEl => {
      const attrs = spec.attrs ?? {};
      const rect = spec.rect ?? { width: 300, height: 80, bottom: 80, right: 300 };
      const style = {
        display: spec.style?.display ?? "block",
        visibility: spec.style?.visibility ?? "visible",
        opacity: spec.style?.opacity ?? "1",
      };
      const classes = new Set((attrs["class"] ?? "").split(/\s+/).filter(Boolean));
      const children: FakeEl[] = [];
      const findDescendant = (nodes: readonly FakeEl[], sel: string): FakeEl | null => {
        for (const node of nodes) {
          if (matches(node, sel)) return node;
          const nested = findDescendant(node.children, sel);
          if (nested) return nested;
        }
        return null;
      };
      const el: FakeEl = {
        tag: spec.tag,
        tagName: spec.tag.toUpperCase(),
        id: spec.id ?? "",
        parentElement,
        style,
        children,
        classList: { contains: (cls) => classes.has(cls) },
        getAttribute: (name) => attrs[name] ?? null,
        getBoundingClientRect: () => rect,
        querySelector: (sel) => findDescendant(children, sel),
      };
      all.push(el);
      for (const child of spec.children ?? []) children.push(build(child, el));
      return el;
    };
    for (const root of roots) build(root, null);
    const document = { querySelectorAll: (sel: string) => all.filter((el) => matches(el, sel)) };
    return runInNewContext(CAPTCHA_READ_DOM, { document, window: {}, getComputedStyle: (el: FakeEl) => el.style }) as CaptchaDomSnapshot;
  };

  it("detects a visible hCaptcha checkbox iframe inside Recruitee's input-captchaToken wrapper (no .h-captcha class)", () => {
    const snap = runReadDom([
      { tag: "script", id: "hcaptcha-api-script-id", attrs: { src: HCAP } },
      {
        tag: "div",
        id: "input-captchaToken-4f2a",
        children: [
          {
            tag: "iframe",
            attrs: {
              title: "Widget containing checkbox for hCaptcha security challenge",
              src: "https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=checkbox",
            },
          },
        ],
      },
    ]);
    const facts = domSnapshotToFacts(snap);
    expect(detectCaptchaVendor(facts)).toBe("hcaptcha");
    expect(facts.visibleChallenge).toBe(true);
    expect(captchaIsInvisibleOnly(facts, { hcaptchaAutosend: true })).toBe(false);
  });

  it("treats a hidden hCaptcha iframe with invisible .h-captcha host as invisible-only when flag is on", () => {
    const snap = runReadDom([
      { tag: "script", attrs: { src: HCAP } },
      { tag: "div", attrs: { class: "h-captcha", "data-size": "invisible" } },
      {
        tag: "div",
        style: { visibility: "hidden" },
        children: [
          {
            tag: "iframe",
            attrs: {
              title: "Main content of the hCaptcha challenge",
              src: "https://newassets.hcaptcha.com/captcha/v1/abc/static/hcaptcha.html#frame=challenge",
            },
          },
        ],
      },
    ]);
    const facts = domSnapshotToFacts(snap);
    expect(detectCaptchaVendor(facts)).toBe("hcaptcha");
    expect(facts.visibleChallenge).toBe(false);
    expect(captchaIsInvisibleOnly(facts, { hcaptchaAutosend: true })).toBe(true);
  });
});

describe("T-116: probeCaptchaDetails, summary, lane, canAutoSend and pre-submit gate", () => {
  const prevFlag = process.env.JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA;
  const prevHosts = process.env.JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA_HOSTS;

  afterEach(() => {
    if (prevFlag === undefined) delete process.env.JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA;
    else process.env.JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA = prevFlag;
    if (prevHosts === undefined) delete process.env.JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA_HOSTS;
    else process.env.JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA_HOSTS = prevHosts;
  });

  const makePage = (url: string, snap: CaptchaDomSnapshot) => ({
    url: () => url,
    locator: () => ({ count: async () => 0, first: () => ({ count: async () => 0 }) }),
    waitForTimeout: vi.fn(async () => undefined),
    evaluate: async () => snap,
  }) as unknown as Parameters<typeof probeCaptchaDetails>[0];

  const invisibleHcapSnap: CaptchaDomSnapshot = {
    refs: [HCAP, " input-captchaToken-4f2a"],
    enterpriseGlobal: false,
    frames: [],
    hosts: [],
  };

  it("probeCaptchaDetails honours flag and host scope", async () => {
    delete process.env.JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA;
    expect(await probeCaptchaDetails(makePage("https://jobs.lever.co/acme/1", invisibleHcapSnap))).toEqual({
      vendor: "hcaptcha",
      invisibleOnly: false,
      visibleChallenge: "false",
    });

    process.env.JOBHUNT_AUTOSEND_INVISIBLE_HCAPTCHA = "1";
    expect(await probeCaptchaDetails(makePage("https://jobs.lever.co/acme/1", invisibleHcapSnap))).toEqual({
      vendor: "hcaptcha",
      invisibleOnly: true,
      visibleChallenge: "false",
    });
    expect(await probeCaptchaDetails(makePage("https://futurewhiz.recruitee.com/o/r/c/new", invisibleHcapSnap))).toEqual({
      vendor: "hcaptcha",
      invisibleOnly: true,
      visibleChallenge: "false",
    });
    expect(await probeCaptchaDetails(makePage("https://dpgmedia.nl/jobs/1", invisibleHcapSnap))).toEqual({
      vendor: "hcaptcha",
      invisibleOnly: false,
      visibleChallenge: "false",
    });
  });

  const emailField: ScrapedField = { selector: "#email", type: "email", label: "Email", required: true };
  const hcapField = (invisibleOnly: boolean | undefined, visibleChallenge?: ScrapedField["visibleChallenge"]): ScrapedField => ({
    selector: "[data-sitekey]",
    type: "captcha",
    label: VENDOR_LABEL.hcaptcha,
    required: false,
    isCaptcha: true,
    ...(invisibleOnly === undefined ? {} : { invisibleOnly }),
    ...(visibleChallenge === undefined ? {} : { visibleChallenge }),
  });

  it("summariseFormPlan gates hCaptcha on invisibleHcaptchaAutosend independently of reCAPTCHA flag", () => {
    const held = summariseFormPlan([], [emailField, hcapField(true, "false")], undefined, {
      invisibleAutosend: true,
      invisibleHcaptchaAutosend: false,
    });
    expect(held.hasCaptcha).toBe(true);
    expect(held.captchaProbe).toEqual({ vendor: "hcaptcha", visibleChallenge: "false", flagOn: false });
    const heldLane = routeLane({ kind: "prepared", platform: "lever", summary: { ...held, filled: 3, total: 3, formFields: [] } });
    expect(heldLane.lane).toBe("hand_off");
    expect(heldLane.reason).toContain("[vendor=hcaptcha, visibleChallenge=false, flag=off]");

    const allowed = summariseFormPlan([], [emailField, hcapField(true, "false")], undefined, {
      invisibleAutosend: false,
      invisibleHcaptchaAutosend: true,
    });
    expect(allowed.hasCaptcha).toBe(false);
    expect(allowed.invisibleBotCheck).toBe("hCaptcha");
    expect(allowed.readyToSubmit).toBe(true);
    const autoLane = routeLane({ kind: "prepared", platform: "lever", summary: { ...allowed, filled: 3, total: 3, formFields: [] } });
    expect(autoLane.lane).toBe("auto");
    expect(autoLane.reason).toContain("only an invisible hCaptcha (no visible challenge)");

    const decision = canAutoSend(
      { company: "Acme", url: "https://jobs.lever.co/acme/1" },
      { ...autoLane, summary: { ...allowed, filled: 3, total: 3, formFields: [] } },
      { envOn: true, runtimeOn: true, dailyCap: 10, now: new Date("2026-12-26T08:00:00Z") },
      { sentToday: 0, recent: [] },
    );
    expect(decision).toEqual({ ok: true });
  });

  it("summariseFormPlan hands off when hCaptcha is mixed with reCAPTCHA Enterprise even if both flags are on", () => {
    const recaptchaField: ScrapedField = {
      selector: ".g-recaptcha",
      type: "captcha",
      label: VENDOR_LABEL["recaptcha-enterprise"],
      required: false,
      isCaptcha: true,
      invisibleOnly: true,
      visibleChallenge: "false",
    };
    const s = summariseFormPlan([], [emailField, hcapField(true, "false"), recaptchaField], undefined, {
      invisibleAutosend: true,
      invisibleHcaptchaAutosend: true,
    });
    expect(s.hasCaptcha).toBe(true);
    expect(routeLane({ kind: "prepared", platform: "lever", summary: { ...s, filled: 3, total: 3, formFields: [] } }).lane).toBe("hand_off");
  });

  it("preSubmitBotCheckVerdict clicks only for invisible-only hCaptcha with visibleChallenge=false", () => {
    expect(preSubmitBotCheckVerdict({ vendor: "hcaptcha", invisibleOnly: true, visibleChallenge: "false" })).toBe("click");
    expect(preSubmitBotCheckVerdict({ vendor: "hcaptcha", invisibleOnly: false, visibleChallenge: "false" })).not.toBe("click");
    expect(preSubmitBotCheckVerdict({ vendor: "hcaptcha", invisibleOnly: false, visibleChallenge: "true" })).not.toBe("click");
    expect(preSubmitBotCheckVerdict({ vendor: "hcaptcha", invisibleOnly: false, visibleChallenge: "unknown" })).not.toBe("click");
  });
});
