/**
 * T-129: Cloudflare Turnstile fail-closed visible-widget detection, lane reason probe facts,
 * and scripts/probe-captcha-forms.ts mode / post-fill / token / no-click fixtures.
 */
import { runInNewContext } from "node:vm";
import { describe, expect, it, vi } from "vitest";
import {
  classifyTurnstileDom,
  FILL_FORM_NO_CLICK,
  formatProbeRow,
  parseTurnstileMode,
  PROBE_TABLE_HEADER,
  probeCaptchaForm,
  TURNSTILE_READ_DOM,
  type TurnstileDomSnapshot,
} from "../../../scripts/probe-captcha-forms.js";
import { routeLane } from "../../../src/tools/jobhunt/apply-lane.js";
import {
  CAPTCHA_READ_DOM,
  domSnapshotToFacts,
  LATE_INJECT_MS,
  probeCaptchaDetails,
  VENDOR_LABEL,
  type CaptchaDomSnapshot,
} from "../../../src/tools/jobhunt/captcha-detect.js";
import type { ScrapedField } from "../../../src/tools/jobhunt/form-brain.js";
import { summariseFormPlan } from "../../../src/tools/jobhunt/form-filled.js";

const TS_SCRIPT = "https://challenges.cloudflare.com/turnstile/v0/api.js";
const TS_IFRAME = "https://challenges.cloudflare.com/cdn-cgi/challenge-platform/h/b/turnstile/if/ov2/av0/rcv/0x4";

interface FakeElSpec {
  readonly tag: "script" | "iframe" | "div" | "input" | "textarea" | "select";
  readonly id?: string;
  readonly attrs?: Readonly<Record<string, string>>;
  readonly value?: string;
  readonly textContent?: string;
  readonly rect?: { readonly width: number; readonly height: number; readonly bottom: number; readonly right: number };
  readonly style?: { readonly display?: string; readonly visibility?: string; readonly opacity?: string };
  readonly children?: readonly FakeElSpec[];
  readonly openShadowChildren?: readonly FakeElSpec[];
  readonly closedShadow?: boolean;
}

interface FakeEl {
  readonly tagName: string;
  readonly tag: FakeElSpec["tag"];
  readonly id: string;
  readonly value: string;
  readonly textContent: string;
  readonly parentElement: FakeEl | null;
  readonly style: { readonly display: string; readonly visibility: string; readonly opacity: string };
  readonly children: FakeEl[];
  readonly shadowRoot: { querySelectorAll(sel: string): FakeEl[]; readonly host: FakeEl } | null;
  readonly classList: { contains(cls: string): boolean };
  getAttribute(name: string): string | null;
  getBoundingClientRect(): { readonly width: number; readonly height: number; readonly bottom: number; readonly right: number };
  getRootNode(): { readonly host?: FakeEl };
  querySelector(sel: string): FakeEl | null;
}

function matchesSelectorPart(el: FakeEl, rawPart: string): boolean {
  const part = rawPart.trim();
  if (part === "*") return true;
  if (part === "script[src]") return el.tag === "script" && el.getAttribute("src") !== null;
  if (part === "iframe[src]") return el.tag === "iframe" && el.getAttribute("src") !== null;
  if (part === '[class*="turnstile" i]') return /turnstile/i.test(el.getAttribute("class") ?? "");
  if (part === "[class*='turnstile' i]") return /turnstile/i.test(el.getAttribute("class") ?? "");
  if (part === '[class*="captcha" i]') return /captcha/i.test(el.getAttribute("class") ?? "");
  if (part === "[data-sitekey]") return el.getAttribute("data-sitekey") !== null;
  if (part === '[id*="captcha" i]') return /captcha/i.test(el.id);
  if (part === 'iframe[src*="recaptcha" i]') return el.tag === "iframe" && /recaptcha/i.test(el.getAttribute("src") ?? "");
  if (part === 'iframe[src*="hcaptcha" i]') return el.tag === "iframe" && /hcaptcha/i.test(el.getAttribute("src") ?? "");
  if (part === 'iframe[title*="hcaptcha" i]') return el.tag === "iframe" && /hcaptcha/i.test(el.getAttribute("title") ?? "");
  if (part === 'iframe[title*="recaptcha" i]') return el.tag === "iframe" && /recaptcha/i.test(el.getAttribute("title") ?? "");
  if (part === 'iframe[src*="challenges.cloudflare.com" i]') {
    return el.tag === "iframe" && /challenges\.cloudflare\.com/i.test(el.getAttribute("src") ?? "");
  }
  if (part === 'iframe[src*="turnstile" i]') return el.tag === "iframe" && /turnstile/i.test(el.getAttribute("src") ?? "");
  if (part === 'iframe[src*="captcha-delivery" i]') {
    return el.tag === "iframe" && /captcha-delivery/i.test(el.getAttribute("src") ?? "");
  }
  if (part === ".g-recaptcha") return el.classList.contains("g-recaptcha");
  if (part === ".h-captcha") return el.classList.contains("h-captcha");
  if (part === ".cf-turnstile") return el.classList.contains("cf-turnstile");
  if (part === 'iframe[src*="recaptcha" i][src*="size=invisible" i]') {
    const src = el.getAttribute("src") ?? "";
    return el.tag === "iframe" && /recaptcha/i.test(src) && /size=invisible/i.test(src);
  }
  if (part === "[data-appearance]") return el.getAttribute("data-appearance") !== null;
  if (part === "[data-execution]") return el.getAttribute("data-execution") !== null;
  if (part === "script") return el.tag === "script";
  if (part === 'input[name="cf-turnstile-response"]') {
    return el.tag === "input" && el.getAttribute("name") === "cf-turnstile-response";
  }
  if (part === 'textarea[name="cf-turnstile-response"]') {
    return el.tag === "textarea" && el.getAttribute("name") === "cf-turnstile-response";
  }
  throw new Error(`Unexpected selector in fake DOM: ${part}`);
}

function matches(el: FakeEl, sel: string): boolean {
  return sel.split(",").some((part) => matchesSelectorPart(el, part));
}

function runScriptOnDom<T>(script: string, roots: readonly FakeElSpec[], window: Record<string, unknown> = {}): T {
  const lightAll: FakeEl[] = [];
  const collectLight = (nodes: readonly FakeEl[], sel: string): FakeEl[] => {
    const out: FakeEl[] = [];
    for (const node of nodes) {
      if (matches(node, sel)) out.push(node);
      out.push(...collectLight(node.children, sel));
    }
    return out;
  };
  const findDescendant = (nodes: readonly FakeEl[], sel: string): FakeEl | null => {
    for (const node of nodes) {
      if (matches(node, sel)) return node;
      const nested = findDescendant(node.children, sel);
      if (nested) return nested;
    }
    return null;
  };

  const build = (
    spec: FakeElSpec,
    parentElement: FakeEl | null,
    rootNode: { readonly host?: FakeEl },
    bucket: FakeEl[],
  ): FakeEl => {
    const attrs = spec.attrs ?? {};
    const rect = spec.rect ?? { width: 300, height: 65, bottom: 65, right: 300 };
    const style = {
      display: spec.style?.display ?? "block",
      visibility: spec.style?.visibility ?? "visible",
      opacity: spec.style?.opacity ?? "1",
    };
    const classes = new Set((attrs["class"] ?? "").split(/\s+/).filter(Boolean));
    const children: FakeEl[] = [];
    const shadowChildren: FakeEl[] = [];
    const el: FakeEl = {
      tagName: spec.tag.toUpperCase(),
      tag: spec.tag,
      id: spec.id ?? "",
      value: spec.value ?? "",
      textContent: spec.textContent ?? "",
      parentElement,
      style,
      children,
      shadowRoot: null,
      classList: { contains: (cls) => classes.has(cls) },
      getAttribute: (name) => attrs[name] ?? null,
      getBoundingClientRect: () => rect,
      getRootNode: () => rootNode,
      querySelector: (sel) => findDescendant(children, sel),
    };
    bucket.push(el);
    for (const child of spec.children ?? []) {
      children.push(build(child, el, rootNode, bucket));
    }
    if (spec.openShadowChildren) {
      const shadowRoot = {
        host: el,
        querySelectorAll: (sel: string) => collectLight(shadowChildren, sel),
      };
      (el as { shadowRoot: typeof shadowRoot }).shadowRoot = shadowRoot;
      for (const child of spec.openShadowChildren) {
        shadowChildren.push(build(child, null, shadowRoot, []));
      }
    }
    return el;
  };

  const docRoot = {};
  for (const spec of roots) build(spec, null, docRoot, lightAll);
  const document = { querySelectorAll: (sel: string) => lightAll.filter((el) => matches(el, sel)) };
  const getComputedStyle = (el: FakeEl) => el.style;
  return runInNewContext(script, { document, window, getComputedStyle }) as T;
}

function runReadDom(roots: readonly FakeElSpec[]): CaptchaDomSnapshot {
  return runScriptOnDom<CaptchaDomSnapshot>(CAPTCHA_READ_DOM, roots);
}

describe("T-129: Turnstile visible-widget detection fails closed", () => {
  it("explicit turnstile.render('#cf-box') with no turnstile class and no observable iframe does not read visibleChallenge=false", async () => {
    const snap = runReadDom([
      { tag: "script", attrs: { src: TS_SCRIPT } },
      { tag: "div", id: "cf-box" },
    ]);
    const facts = domSnapshotToFacts(snap);
    expect(facts.visibleChallenge).not.toBe(false);

    const fakePage = {
      locator: () => ({ count: async () => 0, first: () => ({ count: async () => 0 }) }),
      waitForTimeout: async () => undefined,
      evaluate: async () => snap,
    } as unknown as Parameters<typeof probeCaptchaDetails>[0];
    const probe = await probeCaptchaDetails(fakePage);
    expect(probe.vendor).toBe("turnstile");
    expect(probe.invisibleOnly).toBe(false);
    expect(["true", "unknown"]).toContain(probe.visibleChallenge);
  });

  it("explicit turnstile.render('#cf-box') with a visible Turnstile iframe reads visibleChallenge=true", () => {
    const snap = runReadDom([
      { tag: "script", attrs: { src: TS_SCRIPT } },
      {
        tag: "div",
        id: "cf-box",
        children: [{ tag: "iframe", attrs: { src: TS_IFRAME } }],
      },
    ]);
    expect(domSnapshotToFacts(snap).visibleChallenge).toBe(true);
  });

  it("widget rendered into an open shadow root reads visibleChallenge=true", () => {
    const snap = runReadDom([
      { tag: "script", attrs: { src: TS_SCRIPT } },
      {
        tag: "div",
        id: "cf-box",
        openShadowChildren: [{ tag: "iframe", attrs: { src: TS_IFRAME } }],
      },
    ]);
    expect(domSnapshotToFacts(snap).visibleChallenge).toBe(true);
  });

  it("widget inside an open shadow root respects a hidden shadow host", () => {
    const snap = runReadDom([
      { tag: "script", attrs: { src: TS_SCRIPT } },
      {
        tag: "div",
        id: "cf-box",
        style: { display: "none" },
        openShadowChildren: [{ tag: "iframe", attrs: { src: TS_IFRAME } }],
      },
    ]);
    expect(domSnapshotToFacts(snap).visibleChallenge).toBe(false);
  });

  it("widget rendered into a closed shadow root fails closed (unknown, never false)", () => {
    const snap = runReadDom([
      { tag: "script", attrs: { src: TS_SCRIPT } },
      { tag: "div", id: "cf-box", closedShadow: true },
    ]);
    expect(domSnapshotToFacts(snap).visibleChallenge).toBeUndefined();
  });

  it("visible classless container with data-sitekey reads visibleChallenge=true", () => {
    const snap = runReadDom([
      { tag: "script", attrs: { src: TS_SCRIPT } },
      { tag: "div", id: "cf-box", attrs: { "data-sitekey": "0x4AAAAAAA" } },
    ]);
    expect(domSnapshotToFacts(snap).visibleChallenge).toBe(true);
  });

  it("hidden classless container with data-sitekey and no iframe fails closed (unknown, never false)", () => {
    const snap = runReadDom([
      { tag: "script", attrs: { src: TS_SCRIPT } },
      {
        tag: "div",
        id: "cf-box",
        attrs: { "data-sitekey": "0x4AAAAAAA" },
        rect: { width: 0, height: 0, bottom: 0, right: 0 },
      },
    ]);
    expect(domSnapshotToFacts(snap).visibleChallenge).toBeUndefined();
  });

  it("Greenhouse BEM layout class application--turnstile without Turnstile script stays unaffected", () => {
    const snap: CaptchaDomSnapshot = {
      refs: ["application--turnstile "],
      enterpriseGlobal: false,
      frames: [],
      hosts: [],
    };
    expect(domSnapshotToFacts(snap).visibleChallenge).toBe(false);
  });
});

describe("T-129: Turnstile lane reason carries probe facts with flag=n/a", () => {
  it.each(["true", "false", "unknown"] as const)(
    "reports [vendor=turnstile, visibleChallenge=%s, flag=n/a] regardless of reCAPTCHA flag",
    (visibleChallenge) => {
      const turnstileField: ScrapedField = {
        selector: "[data-sitekey]",
        type: "captcha",
        label: VENDOR_LABEL.turnstile,
        required: false,
        isCaptcha: true,
        visibleChallenge,
      };
      const fields: ScrapedField[] = [
        { selector: "#email", type: "text", label: "Email", required: false },
        turnstileField,
      ];
      for (const invisibleAutosend of [false, true]) {
        const s = summariseFormPlan([], fields, undefined, { invisibleAutosend });
        expect(s.hasCaptcha).toBe(true);
        const v = routeLane({
          kind: "prepared",
          platform: "workable",
          summary: { ...s, filled: 2, total: 2, formFields: [] },
        });
        expect(v.lane).toBe("hand_off");
        expect(v.reason).toBe(
          `Bot check on the form (Cloudflare Turnstile); a person has to solve it [vendor=turnstile, visibleChallenge=${visibleChallenge}, flag=n/a]`,
        );
      }
    },
  );
});

describe("T-129: scripts/probe-captcha-forms.ts Turnstile mode, post-fill re-probe and token check", () => {
  it.each([
    ["data-appearance=always", { appearances: ["always"], executions: [], renderScripts: [] }, "managed"],
    ["data-appearance=interaction-only", { appearances: ["interaction-only"], executions: [], renderScripts: [] }, "interaction-only"],
    ["data-appearance=execute", { appearances: ["execute"], executions: [], renderScripts: [] }, "execute"],
    ["data-execution=execute", { appearances: [], executions: ["execute"], renderScripts: [] }, "execute"],
    ["data-execution=render", { appearances: [], executions: ["render"], renderScripts: [] }, "managed"],
    [
      "inline turnstile.render interaction-only",
      { appearances: [], executions: [], renderScripts: ["turnstile.render('#cf-box', { sitekey: '0x4', appearance: 'interaction-only' });"] },
      "interaction-only",
    ],
    [
      "inline turnstile.render execute",
      { appearances: [], executions: [], renderScripts: ["turnstile.render('#cf-box', { sitekey: '0x4', execution: 'execute' });"] },
      "execute",
    ],
    [
      "inline turnstile.render managed",
      { appearances: [], executions: [], renderScripts: ["turnstile.render('#cf-box', { sitekey: '0x4', appearance: 'always' });"] },
      "managed",
    ],
    [
      "no mode attribute or render option",
      { appearances: [], executions: [], renderScripts: ["turnstile.render('#cf-box', { sitekey: '0x4' });"] },
      "unknown",
    ],
  ] as const)("parseTurnstileMode(%s) -> %s", (_label, input, expected) => {
    expect(parseTurnstileMode(input)).toBe(expected);
  });

  it("TURNSTILE_READ_DOM reads attributes, captured render calls, inline scripts and token (including open shadow root)", () => {
    const managed = runScriptOnDom<TurnstileDomSnapshot>(TURNSTILE_READ_DOM, [
      { tag: "div", attrs: { class: "cf-turnstile", "data-appearance": "always" } },
      { tag: "input", attrs: { name: "cf-turnstile-response" }, value: "" },
    ]);
    expect(classifyTurnstileDom(managed)).toEqual({ mode: "managed", hasToken: false });

    const interactionOnly = runScriptOnDom<TurnstileDomSnapshot>(TURNSTILE_READ_DOM, [
      { tag: "div", id: "cf-box", openShadowChildren: [{ tag: "input", attrs: { name: "cf-turnstile-response" }, value: "tok-abc" }] },
      { tag: "script", textContent: "window.turnstile.render('#cf-box', { appearance: 'interaction-only' });" },
    ]);
    expect(classifyTurnstileDom(interactionOnly)).toEqual({ mode: "interaction-only", hasToken: true });

    const executeFromHook = runScriptOnDom<TurnstileDomSnapshot>(
      TURNSTILE_READ_DOM,
      [{ tag: "div", id: "cf-box" }],
      { __probeTurnstileCalls: [{ appearance: "", execution: "execute" }] },
    );
    expect(classifyTurnstileDom(executeFromHook)).toEqual({ mode: "execute", hasToken: false });
  });

  it.each([
    [
      "managed",
      { refs: [TS_SCRIPT, "cf-turnstile "], enterpriseGlobal: false, frames: [], hosts: [{ isRecaptcha: false, isTurnstile: true, dataSize: "", hasInvisibleAnchor: false, shown: true }] },
      { refs: [TS_SCRIPT, "cf-turnstile "], enterpriseGlobal: false, frames: [], hosts: [{ isRecaptcha: false, isTurnstile: true, dataSize: "", hasInvisibleAnchor: false, shown: true }] },
      { appearances: ["always"], executions: [], renderScripts: [], hasToken: false },
      "true",
      "true",
      false,
    ],
    [
      "interaction-only",
      { refs: [TS_SCRIPT], enterpriseGlobal: false, frames: [], hosts: [] },
      { refs: [TS_SCRIPT], enterpriseGlobal: false, frames: [{ src: TS_IFRAME, shown: true }], hosts: [] },
      { appearances: ["interaction-only"], executions: [], renderScripts: [], hasToken: false },
      "unknown",
      "true",
      false,
    ],
    [
      "execute",
      { refs: [TS_SCRIPT], enterpriseGlobal: false, frames: [], hosts: [] },
      { refs: [TS_SCRIPT], enterpriseGlobal: false, frames: [{ src: TS_IFRAME, shown: false }], hosts: [] },
      { appearances: [], executions: ["execute"], renderScripts: [], hasToken: true },
      "unknown",
      "false",
      true,
    ],
  ] as const)(
    "probeCaptchaForm(%s) probes load, fills without clicking, re-probes, and reports token presence",
    async (mode, loadDom, postFillDom, tsDom, expectedLoad, expectedAfter, expectedToken) => {
      const events: string[] = [];
      let domReadCount = 0;
      const clickSpy = vi.fn(async () => {
        throw new Error("probe must never click");
      });
      const waitForTimeout = vi.fn(async () => undefined);
      const fakePage = {
        locator: () => ({ count: async () => 0, first: () => ({ count: async () => 0 }), click: clickSpy }),
        click: clickSpy,
        mouse: { click: clickSpy },
        waitForTimeout,
        evaluate: vi.fn(async (script: string) => {
          if (script === CAPTCHA_READ_DOM) {
            domReadCount += 1;
            events.push(domReadCount === 1 ? "dom-load" : "dom-after-fill");
            return domReadCount === 1 ? loadDom : postFillDom;
          }
          if (script === FILL_FORM_NO_CLICK) {
            events.push("fill-no-click");
            return 2;
          }
          if (script === TURNSTILE_READ_DOM) {
            events.push("ts-read");
            return tsDom;
          }
          throw new Error("Unexpected script evaluated by probeCaptchaForm");
        }),
      } as unknown as Parameters<typeof probeCaptchaForm>[0];

      const row = await probeCaptchaForm(fakePage, "https://apply.workable.com/acme/j/123/", false);
      expect(row).toEqual({
        url: "https://apply.workable.com/acme/j/123/",
        vendor: "turnstile",
        invisibleOnly: false,
        visibleChallengeAtLoad: expectedLoad,
        turnstileMode: mode,
        visibleChallengeAfterFill: expectedAfter,
        turnstileToken: expectedToken,
        flagOn: false,
        lane: "hand_off",
      });
      expect(events).toEqual(["dom-load", "ts-read", "fill-no-click", "dom-after-fill", "ts-read"]);
      expect(waitForTimeout).toHaveBeenCalledWith(LATE_INJECT_MS);
      expect(clickSpy).not.toHaveBeenCalled();
      expect(PROBE_TABLE_HEADER.split(" | ")).toHaveLength(9);
      expect(formatProbeRow(row)).toBe(
        `https://apply.workable.com/acme/j/123/ | turnstile | false | ${expectedLoad} | ${mode} | ${expectedAfter} | ${expectedToken} | off | hand_off`,
      );
    },
  );

  it("probeCaptchaForm leaves Turnstile columns as n/a and skips fill for non-Turnstile forms", async () => {
    const evaluate = vi.fn(async (script: string) => {
      if (script === CAPTCHA_READ_DOM) {
        return { refs: [], enterpriseGlobal: false, frames: [], hosts: [] };
      }
      throw new Error(`Unexpected script for non-Turnstile form: ${script}`);
    });
    const fakePage = {
      locator: () => ({ count: async () => 0, first: () => ({ count: async () => 0 }) }),
      waitForTimeout: async () => undefined,
      evaluate,
    } as unknown as Parameters<typeof probeCaptchaForm>[0];

    const row = await probeCaptchaForm(fakePage, "https://jobs.lever.co/acme/123", false);
    expect(row).toEqual({
      url: "https://jobs.lever.co/acme/123",
      vendor: null,
      invisibleOnly: false,
      visibleChallengeAtLoad: "false",
      turnstileMode: "n/a",
      visibleChallengeAfterFill: "n/a",
      turnstileToken: "n/a",
      flagOn: false,
      lane: "no bot check",
    });
  });
});
