/**
 * T-94: a form whose only bot check is an invisible reCAPTCHA Enterprise may auto-send when
 * JOBHUNT_AUTOSEND_INVISIBLE_RECAPTCHA is on (default off). A visible challenge hands off in both states.
 */
import { describe, expect, it, vi } from "vitest";
import type { JobApplication } from "../../../src/db/schema.js";
import { captchaIsInvisibleOnly, invisibleAutosendOn } from "../../../src/tools/jobhunt/captcha-detect.js";
import { routeLane } from "../../../src/tools/jobhunt/apply-lane.js";
import { summariseFormPlan } from "../../../src/tools/jobhunt/form-filled.js";
import type { ScrapedField } from "../../../src/tools/jobhunt/form-brain.js";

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
const cap = (invisibleOnly: boolean | undefined): ScrapedField => ({
  selector: "[data-sitekey]", type: "captcha", label: "reCAPTCHA Enterprise", required: false, isCaptcha: true,
  ...(invisibleOnly === undefined ? {} : { invisibleOnly }),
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

  it("invisible badge + hidden bframe is invisible-only; a visible checkbox frame is not", async () => {
    const { chromium } = await import("playwright");
    const { probeCaptcha } = await import("../../../src/tools/jobhunt/captcha-detect.js");
    let browser;
    try {
      browser = await chromium.launch({ headless: true }).catch(() => chromium.launch({ headless: true, channel: "chrome" }));
    } catch (err) {
      if (!/Executable doesn't exist|is not found at/.test((err as Error).message)) throw err;
      return; // no browser on this machine: CI runs it
    }
    try {
      const page = await browser.newPage();
      await page.setContent(INVISIBLE);
      expect(await probeCaptcha(page)).toEqual({ vendor: "recaptcha-enterprise", invisibleOnly: true });
      await page.setContent(VISIBLE);
      expect(await probeCaptcha(page)).toEqual({ vendor: "recaptcha-enterprise", invisibleOnly: false });
    } finally {
      await browser.close();
    }
  }, 60_000);
});
