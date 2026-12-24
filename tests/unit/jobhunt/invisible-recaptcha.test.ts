/**
 * T-94: a form whose only bot check is an invisible reCAPTCHA Enterprise may auto-send when
 * JOBHUNT_AUTOSEND_INVISIBLE_RECAPTCHA is on (default off). A visible challenge hands off in both states.
 */
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import type { JobApplication } from "../../../src/db/schema.js";
import {
  CAPTCHA_READ_DOM,
  captchaIsInvisibleOnly,
  captchaVendorOf,
  captchaVendorSlug,
  detectCaptchaVendor,
  domSnapshotToFacts,
  hasVisibleCaptchaChallenge,
  invisibleAutosendOn,
  isInvisibleCaptchaHost,
  LATE_INJECT_MS,
  probeCaptcha,
  probeCaptchaDetails,
  VENDOR_LABEL,
  type CaptchaDomSnapshot,
} from "../../../src/tools/jobhunt/captcha-detect.js";
import { routeLane } from "../../../src/tools/jobhunt/apply-lane.js";
import { summariseFormPlan } from "../../../src/tools/jobhunt/form-filled.js";
import type { ScrapedField } from "../../../src/tools/jobhunt/form-brain.js";
import { scrapePageFields } from "../../../src/tools/jobhunt/form-scraper.js";

vi.mock("../../../src/infra/logger.js", () => ({
  logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const ENT = "https://www.google.com/recaptcha/enterprise.js?render=6Lc";
const INVISIBLE_ANCHOR = "https://www.recaptcha.net/recaptcha/enterprise/anchor?ar=1&k=x&size=invisible";

describe("captchaIsInvisibleOnly (pure classifier)", () => {
  it("T-112: an unrecognised bot check beside enterprise (Arkose, GeeTest, a captcha image) is not invisible-only", () => {
    for (const other of ["https://client-api.arkoselabs.com/v2/api.js", "https://static.geetest.com/v4/gt4.js", "captcha-image ", "https://example.com/js/mtcaptcha.min.js"]) {
      expect(captchaIsInvisibleOnly({ refs: [ENT, other], enterpriseGlobal: true, visibleChallenge: false })).toBe(false);
    }
  });
  it("enterprise.js + badge, no visible challenge: invisible-only", () => {
    expect(captchaIsInvisibleOnly({ refs: [ENT, INVISIBLE_ANCHOR, "grecaptcha-badge"], enterpriseGlobal: true, visibleChallenge: false })).toBe(true);
  });
  it("a visible challenge (checkbox / bframe on screen): not invisible-only", () => {
    expect(captchaIsInvisibleOnly({ refs: [ENT], enterpriseGlobal: true, visibleChallenge: true })).toBe(false);
  });
  it("unknown visibility (older facts) is treated as visible", () => {
    expect(captchaIsInvisibleOnly({ refs: [ENT], enterpriseGlobal: true })).toBe(false);
  });
  it.each([
    ["hCaptcha", "https://js.hcaptcha.com/1/api.js"],
    ["Turnstile", "https://challenges.cloudflare.com/turnstile/v0/api.js"],
    ["DataDome", "https://geo.captcha-delivery.com/captcha/?x=1"],
  ])("%s next to enterprise.js: not invisible-only", (_n, ref) => {
    expect(captchaIsInvisibleOnly({ refs: [ENT, ref], enterpriseGlobal: true, visibleChallenge: false })).toBe(false);
  });
  it("a non-enterprise vendor alone: not invisible-only", () => {
    expect(captchaIsInvisibleOnly({ refs: ["https://js.hcaptcha.com/1/api.js"], enterpriseGlobal: false, visibleChallenge: false })).toBe(false);
  });
});

describe("flag", () => {
  it("is off by default and on only for 1/true", () => {
    expect(invisibleAutosendOn({})).toBe(false);
    expect(invisibleAutosendOn({ JOBHUNT_AUTOSEND_INVISIBLE_RECAPTCHA: "0" })).toBe(false);
    expect(invisibleAutosendOn({ JOBHUNT_AUTOSEND_INVISIBLE_RECAPTCHA: "1" })).toBe(true);
    expect(invisibleAutosendOn({ JOBHUNT_AUTOSEND_INVISIBLE_RECAPTCHA: "true" })).toBe(true);
  });
});

const field = (label: string, type: ScrapedField["type"] = "text"): ScrapedField => ({ selector: `#${label}`, type, label, required: false });
const cap = (invisibleOnly: boolean | undefined, visibleChallenge?: ScrapedField["visibleChallenge"]): ScrapedField => ({
  selector: "[data-sitekey]", type: "captcha", label: "reCAPTCHA Enterprise", required: false, isCaptcha: true,
  ...(invisibleOnly === undefined ? {} : { invisibleOnly }),
  ...(visibleChallenge === undefined ? {} : { visibleChallenge }),
});
const fields = (c: ScrapedField): ScrapedField[] => [field("Email"), c];

describe("summary + lane, flag off vs on", () => {
  it("flag off: invisible-only enterprise is today's hand-off", () => {
    const s = summariseFormPlan([], fields(cap(true)), undefined, { invisibleAutosend: false });
    expect(s.hasCaptcha).toBe(true);
    const v = routeLane({ kind: "prepared", platform: "ashby", summary: { ...s, filled: 3, total: 3, formFields: [] } });
    expect(v.lane).toBe("hand_off");
    expect(v.reason).toContain("Bot check on the form (reCAPTCHA Enterprise)");
  });
  it("flag on: invisible-only enterprise is not a hard block and reaches lane auto (Ashby)", () => {
    const s = summariseFormPlan([], fields(cap(true)), undefined, { invisibleAutosend: true });
    expect(s.hasCaptcha).toBe(false);
    expect(s.readyToSubmit).toBe(true);
    const v = routeLane({ kind: "prepared", platform: "ashby", summary: { ...s, filled: 3, total: 3, formFields: [] } });
    expect(v.lane).toBe("auto");
    expect(v.reason).toContain("invisible reCAPTCHA Enterprise");
  });
  it.each([true, false])("visible challenge hands off with the flag %s", (on) => {
    for (const c of [cap(false), cap(undefined)]) {
      const s = summariseFormPlan([], fields(c), undefined, { invisibleAutosend: on });
      expect(s.hasCaptcha).toBe(true);
      expect(routeLane({ kind: "prepared", platform: "ashby", summary: { ...s, filled: 3, total: 3, formFields: [] } }).lane).toBe("hand_off");
    }
  });
});

describe("T-122: hand_off reason records probe facts (vendor, visibleChallenge, flag)", () => {
  it("captchaVendorSlug maps every known label to its slug and leaves unknown labels null", () => {
    for (const [slug, label] of Object.entries(VENDOR_LABEL)) {
      expect(captchaVendorSlug(label)).toBe(slug);
    }
    expect(captchaVendorSlug("CAPTCHA")).toBeNull();
    expect(captchaVendorSlug("Something else")).toBeNull();
  });

  it("records vendor, visibleChallenge=false and flag=off when an invisible-only form is held by the flag", () => {
    const s = summariseFormPlan([], fields(cap(true, "false")), undefined, { invisibleAutosend: false });
    expect(s.captchaProbe).toEqual({ vendor: "recaptcha-enterprise", visibleChallenge: "false", flagOn: false });
    const v = routeLane({ kind: "prepared", platform: "ashby", summary: { ...s, filled: 3, total: 3, formFields: [] } });
    expect(v.lane).toBe("hand_off");
    expect(v.reason).toContain("[vendor=recaptcha-enterprise, visibleChallenge=false, flag=off]");
  });

  it("records vendor, visibleChallenge=true and flag=on when a visible challenge blocks auto-send", () => {
    const s = summariseFormPlan([], fields(cap(false, "true")), undefined, { invisibleAutosend: true });
    expect(s.captchaProbe).toEqual({ vendor: "recaptcha-enterprise", visibleChallenge: "true", flagOn: true });
    const v = routeLane({ kind: "prepared", platform: "ashby", summary: { ...s, filled: 3, total: 3, formFields: [] } });
    expect(v.lane).toBe("hand_off");
    expect(v.reason).toContain("[vendor=recaptcha-enterprise, visibleChallenge=true, flag=on]");
  });

  it("records vendor, visibleChallenge=false and flag=on when invisibleOnly was refused for another reason", () => {
    const s = summariseFormPlan([], fields(cap(false, "false")), undefined, { invisibleAutosend: true });
    expect(s.captchaProbe).toEqual({ vendor: "recaptcha-enterprise", visibleChallenge: "false", flagOn: true });
    const v = routeLane({ kind: "prepared", platform: "ashby", summary: { ...s, filled: 3, total: 3, formFields: [] } });
    expect(v.lane).toBe("hand_off");
    expect(v.reason).toContain("[vendor=recaptcha-enterprise, visibleChallenge=false, flag=on]");
  });

  it("T-129: a Turnstile row records [vendor=turnstile, visibleChallenge=…, flag=…] and always hands off", () => {
    for (const vis of ["false", "true"] as const) {
      const f: ScrapedField = { selector: "#t", type: "captcha", label: VENDOR_LABEL.turnstile, required: false, isCaptcha: true, visibleChallenge: vis };
      const s = summariseFormPlan([], [f], undefined, { invisibleAutosend: true });
      const v = routeLane({ kind: "prepared", platform: "workable", summary: { ...s, filled: 3, total: 3, formFields: [] } });
      expect(v.lane).toBe("hand_off");
      expect(v.reason).toContain(`[vendor=turnstile, visibleChallenge=${vis}, flag=on]`);
    }
  });

  it("records visibleChallenge=unknown for an unnamed widget whose probe failed", () => {
    const bare: ScrapedField = { selector: "#x", type: "captcha", label: "CAPTCHA", required: false, isCaptcha: true, visibleChallenge: "unknown" };
    const s = summariseFormPlan([], fields(bare), undefined, { invisibleAutosend: true });
    expect(s.captchaProbe).toEqual({ vendor: "unknown", visibleChallenge: "unknown", flagOn: true });
    const v = routeLane({ kind: "prepared", platform: "lever", summary: { ...s, filled: 3, total: 3, formFields: [] } });
    expect(v.lane).toBe("hand_off");
    expect(v.reason).toBe("CAPTCHA or reCAPTCHA widget on the form; a person has to solve it [vendor=unknown, visibleChallenge=unknown, flag=on]");
  });

  it("aggregates mixed captcha field visibility conservatively (true wins over false)", () => {
    const s = summariseFormPlan([], [field("Email"), cap(true, "false"), cap(false, "true")], undefined, { invisibleAutosend: true });
    expect(s.captchaProbe).toEqual({ vendor: "recaptcha-enterprise", visibleChallenge: "true", flagOn: true });
  });

  it("probeCaptchaDetails reports visibleChallenge=unknown when page.evaluate fails", async () => {
    const fakePage = {
      locator: () => ({ count: async () => 0, first: () => ({ count: async () => 0 }) }),
      waitForTimeout: async () => undefined,
      evaluate: async () => { throw new Error("Execution context was destroyed"); },
    } as unknown as Parameters<typeof probeCaptchaDetails>[0];
    expect(await probeCaptchaDetails(fakePage)).toEqual({ vendor: null, invisibleOnly: false, visibleChallenge: "unknown" });
  });
});

describe("T-122: pure host/frame visibility classifier (no browser)", () => {
  it("isInvisibleCaptchaHost accepts explicit data-size=invisible and JS-rendered invisible .g-recaptcha hosts", () => {
    expect(isInvisibleCaptchaHost({ isRecaptcha: true, dataSize: "invisible", hasInvisibleAnchor: false, shown: true })).toBe(true);
    expect(isInvisibleCaptchaHost({ isRecaptcha: true, dataSize: "INVISIBLE", hasInvisibleAnchor: false, shown: true })).toBe(true);
    expect(isInvisibleCaptchaHost({ isRecaptcha: true, dataSize: "", hasInvisibleAnchor: true, shown: true })).toBe(true);
  });

  it("isInvisibleCaptchaHost rejects empty hosts, explicit normal/compact sizes, and non-reCAPTCHA hosts", () => {
    expect(isInvisibleCaptchaHost({ isRecaptcha: true, dataSize: "", hasInvisibleAnchor: false, shown: true })).toBe(false);
    expect(isInvisibleCaptchaHost({ isRecaptcha: true, dataSize: "normal", hasInvisibleAnchor: true, shown: true })).toBe(false);
    expect(isInvisibleCaptchaHost({ isRecaptcha: true, dataSize: "compact", hasInvisibleAnchor: true, shown: true })).toBe(false);
    expect(isInvisibleCaptchaHost({ isRecaptcha: false, dataSize: "", hasInvisibleAnchor: true, shown: true })).toBe(false);
  });

  it("hasVisibleCaptchaChallenge and domSnapshotToFacts classify invisible vs visible snapshots accurately", () => {
    const invisibleSnap: CaptchaDomSnapshot = {
      refs: [ENT, INVISIBLE_ANCHOR, "g-recaptcha "],
      enterpriseGlobal: true,
      frames: [
        { src: INVISIBLE_ANCHOR, shown: true },
        { src: "https://www.google.com/recaptcha/enterprise/bframe?hl=en", shown: false },
      ],
      hosts: [{ isRecaptcha: true, dataSize: "", hasInvisibleAnchor: true, shown: true }],
    };
    expect(hasVisibleCaptchaChallenge(invisibleSnap)).toBe(false);
    expect(captchaIsInvisibleOnly(domSnapshotToFacts(invisibleSnap))).toBe(true);

    const emptyHostSnap: CaptchaDomSnapshot = {
      refs: [ENT, "g-recaptcha "],
      enterpriseGlobal: true,
      frames: [],
      hosts: [{ isRecaptcha: true, dataSize: "", hasInvisibleAnchor: false, shown: true }],
    };
    expect(hasVisibleCaptchaChallenge(emptyHostSnap)).toBe(true);
    expect(captchaIsInvisibleOnly(domSnapshotToFacts(emptyHostSnap))).toBe(false);

    const normalHostSnap: CaptchaDomSnapshot = {
      refs: [ENT, INVISIBLE_ANCHOR, "g-recaptcha "],
      enterpriseGlobal: true,
      frames: [{ src: INVISIBLE_ANCHOR, shown: true }],
      hosts: [{ isRecaptcha: true, dataSize: "normal", hasInvisibleAnchor: true, shown: true }],
    };
    expect(hasVisibleCaptchaChallenge(normalHostSnap)).toBe(true);
    expect(captchaIsInvisibleOnly(domSnapshotToFacts(normalHostSnap))).toBe(false);

    const visibleBframeSnap: CaptchaDomSnapshot = {
      refs: [ENT, INVISIBLE_ANCHOR, "g-recaptcha "],
      enterpriseGlobal: true,
      frames: [
        { src: INVISIBLE_ANCHOR, shown: true },
        { src: "https://www.google.com/recaptcha/enterprise/bframe?hl=en", shown: true },
      ],
      hosts: [{ isRecaptcha: true, dataSize: "", hasInvisibleAnchor: true, shown: true }],
    };
    expect(hasVisibleCaptchaChallenge(visibleBframeSnap)).toBe(true);
    expect(captchaIsInvisibleOnly(domSnapshotToFacts(visibleBframeSnap))).toBe(false);

    const hiddenHostSnap: CaptchaDomSnapshot = {
      refs: [ENT, "g-recaptcha "],
      enterpriseGlobal: true,
      frames: [],
      hosts: [{ isRecaptcha: true, dataSize: "", hasInvisibleAnchor: false, shown: false }],
    };
    expect(hasVisibleCaptchaChallenge(hiddenHostSnap)).toBe(false);
    expect(captchaIsInvisibleOnly(domSnapshotToFacts(hiddenHostSnap))).toBe(true);
  });

  it("CAPTCHA_READ_DOM collects refs, frames and hosts cleanly in a pure JS runtime (no browser)", () => {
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
      if (sel === "script[src], iframe[src]") return (el.tag === "script" || el.tag === "iframe") && el.getAttribute("src") !== null;
      if (sel === '[class*="turnstile" i], [class*="captcha" i], [data-sitekey], [id*="captcha" i]') {
        return /turnstile|captcha/i.test(el.getAttribute("class") ?? "") || el.getAttribute("data-sitekey") !== null || /captcha/i.test(el.id);
      }
      if (sel === 'iframe[src*="recaptcha" i], iframe[title*="recaptcha" i]') {
        return el.tag === "iframe" && (/recaptcha/i.test(el.getAttribute("src") ?? "") || /recaptcha/i.test(el.getAttribute("title") ?? ""));
      }
      if (sel === ".g-recaptcha, .h-captcha, .cf-turnstile, [class*='turnstile' i]") {
        return (
          el.classList.contains("g-recaptcha") ||
          el.classList.contains("h-captcha") ||
          el.classList.contains("cf-turnstile") ||
          /turnstile/i.test(el.getAttribute("class") ?? "")
        );
      }
      if (sel === 'iframe[src*="recaptcha" i][src*="size=invisible" i]') {
        const src = el.getAttribute("src") ?? "";
        return el.tag === "iframe" && /recaptcha/i.test(src) && /size=invisible/i.test(src);
      }
      throw new Error(`Unexpected selector in CAPTCHA_READ_DOM test: ${sel}`);
    };

    const runReadDom = (roots: readonly FakeElSpec[], enterpriseGlobal = true): CaptchaDomSnapshot => {
      const all: FakeEl[] = [];
      const build = (spec: FakeElSpec, parentElement: FakeEl | null): FakeEl => {
        const attrs = spec.attrs ?? {};
        const rect = spec.rect ?? { width: 120, height: 40, bottom: 40, right: 120 };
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
      const window = enterpriseGlobal ? { grecaptcha: { enterprise: {} } } : {};
      const getComputedStyle = (el: FakeEl) => el.style;
      return runInNewContext(CAPTCHA_READ_DOM, { document, window, getComputedStyle }) as CaptchaDomSnapshot;
    };

    const invisibleDom = runReadDom([
      {
        tag: "div",
        attrs: { class: "g-recaptcha", "data-sitekey": "6Lc" },
        children: [
          {
            tag: "div",
            attrs: { class: "grecaptcha-badge" },
            children: [{ tag: "iframe", attrs: { title: "reCAPTCHA", src: INVISIBLE_ANCHOR } }],
          },
        ],
      },
      {
        tag: "div",
        style: { visibility: "hidden" },
        rect: { width: 300, height: 400, bottom: -9600, right: 300 },
        children: [
          {
            tag: "iframe",
            attrs: { title: "recaptcha challenge", src: "https://www.google.com/recaptcha/enterprise/bframe?hl=en" },
            rect: { width: 300, height: 400, bottom: -9600, right: 300 },
          },
        ],
      },
    ]);
    const invisibleFacts = domSnapshotToFacts(invisibleDom);
    expect(detectCaptchaVendor(invisibleFacts)).toBe("recaptcha-enterprise");
    expect(invisibleFacts.visibleChallenge).toBe(false);
    expect(captchaIsInvisibleOnly(invisibleFacts)).toBe(true);

    const emptyHostDom = runReadDom([
      { tag: "script", attrs: { src: ENT } },
      { tag: "div", attrs: { class: "g-recaptcha", "data-sitekey": "6Lc" } },
    ]);
    const emptyHostFacts = domSnapshotToFacts(emptyHostDom);
    expect(detectCaptchaVendor(emptyHostFacts)).toBe("recaptcha-enterprise");
    expect(emptyHostFacts.visibleChallenge).toBe(true);
    expect(captchaIsInvisibleOnly(emptyHostFacts)).toBe(false);

    const normalHostDom = runReadDom([
      {
        tag: "div",
        attrs: { class: "g-recaptcha", "data-sitekey": "6Lc", "data-size": "normal" },
        children: [{ tag: "iframe", attrs: { title: "reCAPTCHA", src: INVISIBLE_ANCHOR } }],
      },
    ]);
    const normalHostFacts = domSnapshotToFacts(normalHostDom);
    expect(normalHostFacts.visibleChallenge).toBe(true);
    expect(captchaIsInvisibleOnly(normalHostFacts)).toBe(false);
  });

  it("probeCaptchaDetails waits LATE_INJECT_MS when enterprise.js is present before its size=invisible iframe mounts", async () => {
    const reads: CaptchaDomSnapshot[] = [
      {
        refs: [ENT, "g-recaptcha "],
        enterpriseGlobal: false,
        frames: [],
        hosts: [{ isRecaptcha: true, dataSize: "", hasInvisibleAnchor: false, shown: true }],
      },
      {
        refs: [ENT, INVISIBLE_ANCHOR, "g-recaptcha "],
        enterpriseGlobal: true,
        frames: [{ src: INVISIBLE_ANCHOR, shown: true }],
        hosts: [{ isRecaptcha: true, dataSize: "", hasInvisibleAnchor: true, shown: true }],
      },
    ];
    let i = 0;
    const waitForTimeout = vi.fn(async () => undefined);
    const fakePage = {
      locator: () => ({ count: async () => 0, first: () => ({ count: async () => 0 }) }),
      waitForTimeout,
      evaluate: async () => reads[i++] ?? reads[reads.length - 1],
    } as unknown as Parameters<typeof probeCaptchaDetails>[0];

    expect(await probeCaptchaDetails(fakePage)).toEqual({
      vendor: "recaptcha-enterprise",
      invisibleOnly: true,
      visibleChallenge: "false",
    });
    expect(waitForTimeout).toHaveBeenCalledTimes(1);
    expect(waitForTimeout).toHaveBeenCalledWith(LATE_INJECT_MS);
  });

  it("probeCaptchaDetails catches a visible checkbox that mounts after enterprise.js loads", async () => {
    const reads: CaptchaDomSnapshot[] = [
      { refs: [ENT], enterpriseGlobal: false, frames: [], hosts: [] },
      {
        refs: [ENT, "https://www.google.com/recaptcha/enterprise/anchor?size=normal&k=x"],
        enterpriseGlobal: true,
        frames: [{ src: "https://www.google.com/recaptcha/enterprise/anchor?size=normal&k=x", shown: true }],
        hosts: [],
      },
    ];
    let i = 0;
    const waitForTimeout = vi.fn(async () => undefined);
    const fakePage = {
      locator: () => ({ count: async () => 0, first: () => ({ count: async () => 0 }) }),
      waitForTimeout,
      evaluate: async () => reads[i++] ?? reads[reads.length - 1],
    } as unknown as Parameters<typeof probeCaptchaDetails>[0];

    expect(await probeCaptchaDetails(fakePage)).toEqual({
      vendor: "recaptcha-enterprise",
      invisibleOnly: false,
      visibleChallenge: "true",
    });
    expect(waitForTimeout).toHaveBeenCalledWith(LATE_INJECT_MS);
  });

  it("probeCaptchaDetails keeps the first enterprise detection if the second read fails mid-navigation", async () => {
    let calls = 0;
    const fakePage = {
      locator: () => ({ count: async () => 0, first: () => ({ count: async () => 0 }) }),
      waitForTimeout: async () => undefined,
      evaluate: async () => {
        calls += 1;
        if (calls === 1) {
          return {
            refs: [ENT, "g-recaptcha "],
            enterpriseGlobal: true,
            frames: [],
            hosts: [{ isRecaptcha: true, dataSize: "", hasInvisibleAnchor: false, shown: true }],
          };
        }
        throw new Error("Execution context was destroyed");
      },
    } as unknown as Parameters<typeof probeCaptchaDetails>[0];

    expect(await probeCaptchaDetails(fakePage)).toEqual({
      vendor: "recaptcha-enterprise",
      invisibleOnly: false,
      visibleChallenge: "true",
    });
  });

  it("probeCaptchaDetails returns immediately without waiting when a non-enterprise vendor is already present", async () => {
    const waitForTimeout = vi.fn(async () => undefined);
    const fakePage = {
      locator: () => ({ count: async () => 0, first: () => ({ count: async () => 0 }) }),
      waitForTimeout,
      evaluate: async () => ({
        refs: ["https://challenges.cloudflare.com/turnstile/v0/api.js", "cf-turnstile "],
        enterpriseGlobal: false,
        frames: [],
        hosts: [{ isRecaptcha: false, dataSize: "", hasInvisibleAnchor: false, shown: true }],
      }),
    } as unknown as Parameters<typeof probeCaptchaDetails>[0];

    expect(await probeCaptchaDetails(fakePage)).toEqual({
      vendor: "turnstile",
      invisibleOnly: false,
      visibleChallenge: "true",
    });
    expect(waitForTimeout).not.toHaveBeenCalled();
  });

  it("T-122: live Greenhouse job-boards refs (layout class application--turnstile) are invisible-only, not a Turnstile vendor", () => {
    const facts = {
      refs: [
        "https://www.gstatic.com/recaptcha/releases/tbQJ9eKDPgXn3mt5uira3Ok9/recaptcha__en.js",
        "https://www.recaptcha.net/recaptcha/enterprise/anchor?ar=1&k=KEY&size=invisible&anchor-ms=20000",
        "application--turnstile ",
        "grecaptcha-badge ",
        "g-recaptcha-response g-recaptcha-response-100000",
      ],
      enterpriseGlobal: true,
      visibleChallenge: false,
    };
    expect(captchaVendorOf("application--turnstile ")).toBeNull();
    expect(captchaVendorOf("cf-turnstile ")).toBe("turnstile");
    expect(captchaIsInvisibleOnly(facts)).toBe(true);
    expect(captchaIsInvisibleOnly({ ...facts, visibleChallenge: true })).toBe(false);
    expect(captchaIsInvisibleOnly({ ...facts, refs: [...facts.refs, "https://challenges.cloudflare.com/turnstile/v0/api.js"] })).toBe(false);
  });

  it("greenhouse platform clears hasCaptcha for invisible-only enterprise and routes to needs_you for the emailed code", () => {
    const s = summariseFormPlan([], fields(cap(true, "false")), undefined, { invisibleAutosend: true });
    expect(s.hasCaptcha).toBe(false);
    expect(s.invisibleBotCheck).toBe("reCAPTCHA Enterprise");
    const v = routeLane({ kind: "prepared", platform: "greenhouse", summary: { ...s, filled: 3, total: 3, formFields: [] } });
    expect(v.lane).toBe("needs_you");
    expect(v.reason).toMatch(/Greenhouse emails a confirmation code/);
  });
});

describe("unconfirmed submit after an invisible-reCAPTCHA form (T-94)", () => {
  it("keeps the hand-off: recorded unconfirmed, never confirmed, never retried", async () => {
    const { runAutoSend } = await import("../../../src/gateway/apply-auto-send.js");
    const row = { id: "r9", company: "Acme", title: "Engineer" };
    const full = { ...row, profile_id: "p1" } as JobApplication;
    const summary = summariseFormPlan([], fields(cap(true)), undefined, { invisibleAutosend: true });
    const record = vi.fn(async () => undefined);
    const d = {
      chatId: () => "c", loadRow: vi.fn(async () => full), letter: vi.fn(async () => ({ ok: true })), reserve: vi.fn(async () => true),
      submit: vi.fn(async () => ({ kind: "unconfirmed" as const, row: full, detail: "no confirmation page after Submit" })),
      record, text: vi.fn(async () => undefined), photo: vi.fn(async () => undefined),
    } as unknown as Parameters<typeof runAutoSend>[3];
    const out = await runAutoSend(row, "p1", summary, d);
    expect(out).toMatchObject({ kind: "sent", result: "unconfirmed" });
    expect(record).toHaveBeenCalledTimes(1);
    expect(record).toHaveBeenCalledWith("r9", "p1", "unconfirmed", expect.any(String));
    expect(record).not.toHaveBeenCalledWith("r9", "p1", "confirmed", expect.anything());
  });
});

describe("live DOM probe (headless chromium)", () => {
  const INVISIBLE = `<form><input name=email><div class=grecaptcha-badge style="position:fixed;right:0;bottom:10px;width:70px;height:60px"></div>
    <div style="visibility:hidden;position:absolute;top:-10000px"><iframe title="recaptcha challenge expires in two minutes" src="https://www.google.com/recaptcha/enterprise/bframe?hl=en" width=300 height=400></iframe></div>
    <iframe title="reCAPTCHA" src="https://www.google.com/recaptcha/enterprise/anchor?size=invisible&k=x" width=0 height=0 style="display:none"></iframe></form>`;
  const VISIBLE = `<form><input name=email><iframe title="reCAPTCHA" src="https://www.google.com/recaptcha/enterprise/anchor?size=normal&k=x" width=304 height=78></iframe></form>`;

  const INVISIBLE_HOST_NO_DATA_SIZE = `<form><input name=email>
    <div class="g-recaptcha" data-sitekey="6Lc" style="width:120px;height:40px">
      <div class="grecaptcha-badge" style="width:70px;height:60px">
        <iframe title="reCAPTCHA" src="https://www.google.com/recaptcha/enterprise/anchor?size=invisible&k=x" width=70 height=60></iframe>
      </div>
    </div>
    <div style="visibility:hidden;position:absolute;top:-10000px"><iframe title="recaptcha challenge expires in two minutes" src="https://www.google.com/recaptcha/enterprise/bframe?hl=en" width=300 height=400></iframe></div>
    </form>`;
  const EMPTY_HOST_NO_DATA_SIZE = `<form><input name=email><div class="g-recaptcha" data-sitekey="6Lc" style="width:304px;height:78px"></div>
    <script src="https://www.google.com/recaptcha/enterprise.js?render=6Lc"></script></form>`;
  const EXPLICIT_NORMAL_HOST_WITH_INVISIBLE_FRAME = `<form><input name=email>
    <div class="g-recaptcha" data-sitekey="6Lc" data-size="normal" style="width:304px;height:78px">
      <iframe title="reCAPTCHA" src="https://www.google.com/recaptcha/enterprise/anchor?size=invisible&k=x" width=70 height=60></iframe>
    </div></form>`;

  it("invisible badge + hidden bframe is invisible-only; a visible checkbox frame is not", async () => {
    const { chromium } = await import("playwright");
    let browser;
    try {
      browser = await chromium.launch({ headless: true }).catch(() => chromium.launch({ headless: true, channel: "chrome" }));
    } catch (err) {
      if (!/Executable doesn't exist|is not found at/.test((err as Error).message)) throw err;
      return; // no browser on this machine: CI runs it
    }
    try {
      const page = await browser.newPage();
      await page.route(/^https?:/, (r) => r.abort());
      await page.setContent(INVISIBLE);
      expect(await probeCaptcha(page)).toEqual({ vendor: "recaptcha-enterprise", invisibleOnly: true });
      expect(await probeCaptchaDetails(page)).toEqual({ vendor: "recaptcha-enterprise", invisibleOnly: true, visibleChallenge: "false" });
      await page.setContent(VISIBLE);
      expect(await probeCaptcha(page)).toEqual({ vendor: "recaptcha-enterprise", invisibleOnly: false });
      expect(await probeCaptchaDetails(page)).toEqual({ vendor: "recaptcha-enterprise", invisibleOnly: false, visibleChallenge: "true" });

      // T-122: JS-rendered invisible .g-recaptcha without data-size attribute containing a size=invisible anchor
      await page.setContent(INVISIBLE_HOST_NO_DATA_SIZE);
      expect(await probeCaptchaDetails(page)).toEqual({ vendor: "recaptcha-enterprise", invisibleOnly: true, visibleChallenge: "false" });
      const scraped = await scrapePageFields(page, "generic");
      const onSummary = summariseFormPlan([], scraped, undefined, { invisibleAutosend: true });
      expect(onSummary.hasCaptcha).toBe(false);
      expect(onSummary.invisibleBotCheck).toBe("reCAPTCHA Enterprise");
      expect(routeLane({ kind: "prepared", platform: "generic", summary: { ...onSummary, filled: 3, total: 3, formFields: [] } }).lane).toBe("auto");
      const offSummary = summariseFormPlan([], scraped, undefined, { invisibleAutosend: false });
      expect(offSummary.hasCaptcha).toBe(true);
      expect(routeLane({ kind: "prepared", platform: "generic", summary: { ...offSummary, filled: 3, total: 3, formFields: [] } }).reason).toContain(
        "[vendor=recaptcha-enterprise, visibleChallenge=false, flag=off]",
      );

      // An unrendered .g-recaptcha host without data-size or invisible anchor stays visible (fail loud)
      await page.setContent(EMPTY_HOST_NO_DATA_SIZE);
      expect(await probeCaptchaDetails(page)).toEqual({ vendor: "recaptcha-enterprise", invisibleOnly: false, visibleChallenge: "true" });

      // Explicit data-size="normal" stays visible even if an invisible iframe sits inside
      await page.setContent(EXPLICIT_NORMAL_HOST_WITH_INVISIBLE_FRAME);
      expect(await probeCaptchaDetails(page)).toEqual({ vendor: "recaptcha-enterprise", invisibleOnly: false, visibleChallenge: "true" });
    } finally {
      await browser.close();
    }
  }, 60_000);
});
