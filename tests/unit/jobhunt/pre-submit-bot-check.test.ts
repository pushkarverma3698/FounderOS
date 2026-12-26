/**
 * T-130: Right before the Submit click, re-run the bot-check probe and refuse to click when a challenge is
 * visible, unknown, non-invisible, or when the probe fails or times out — for every vendor.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  CAPTCHA_READ_DOM,
  checkPreSubmitBotCheck,
  LATE_INJECT_MS,
  PRE_SUBMIT_PROBE_TIMEOUT_MS,
  preSubmitBotCheckVerdict,
  VENDOR_LABEL,
  type CaptchaDomSnapshot,
  type CaptchaProbeResult,
  type CaptchaVendor,
} from "../../../src/tools/jobhunt/captcha-detect.js";
import type { ApplyProfile } from "../../../src/tools/jobhunt/apply-profile.js";

const events: string[] = [];
let nextProbeResponse: CaptchaDomSnapshot | Error = {
  refs: [],
  enterpriseGlobal: false,
  frames: [],
  hosts: [],
};

const fakeButton = {
  getAttribute: vi.fn(async () => null),
  click: vi.fn(async () => {
    events.push("click");
  }),
};

const fakePage = {
  on: vi.fn(),
  goto: vi.fn(async () => undefined),
  url: vi.fn(() => "https://jobs.ashbyhq.com/acme/role-1/application"),
  addInitScript: vi.fn(async () => undefined),
  waitForTimeout: vi.fn(async () => undefined),
  screenshot: vi.fn(async () => Buffer.from("png")),
  locator: vi.fn((selector: string) => {
    if (selector.includes('type="submit"')) {
      return {
        count: async () => 1,
        nth: () => fakeButton,
      };
    }
    return {
      count: async () => 0,
      first: () => ({ count: async () => 0 }),
    };
  }),
  evaluate: vi.fn(async (arg: unknown) => {
    if (arg === CAPTCHA_READ_DOM) {
      events.push("probe");
      if (nextProbeResponse instanceof Error) throw nextProbeResponse;
      return nextProbeResponse;
    }
    return { valid: true };
  }),
};

const fakeBrowser = {
  newPage: vi.fn(async () => fakePage),
  close: vi.fn(async () => undefined),
};

vi.mock("playwright", () => ({
  chromium: {
    launch: vi.fn(async () => fakeBrowser),
  },
}));

vi.mock("../../../src/infra/logger.js", () => ({
  logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock("../../../src/tools/jobhunt/cookie-banner.js", () => ({
  dismissCookieBanner: vi.fn(async () => {
    events.push("dismissCookieBanner");
  }),
}));

vi.mock("../../../src/tools/jobhunt/form-scraper.js", () => ({
  classifyFormTarget: vi.fn(() => ({
    supported: true,
    platform: "ashby",
    targetUrl: "https://jobs.ashbyhq.com/acme/role-1/application",
  })),
  revealPlatformForm: vi.fn(async () => undefined),
  scrapePageFields: vi.fn(async () => [{ selector: "#email", type: "text", label: "Email", required: true }]),
}));

vi.mock("../../../src/tools/jobhunt/form-brain.js", () => ({
  buildFormFillPlan: vi.fn(() => []),
  summariseFormPlan: vi.fn(() => ({
    filled: 1,
    total: 1,
    hasCaptcha: false,
    readyToSubmit: true,
    requiredUnanswered: [],
    formFields: [],
    filledAnswers: [],
  })),
}));

vi.mock("../../../src/tools/jobhunt/form-required-guard.js", () => ({
  emptyStarredFields: vi.fn(async () => []),
}));

vi.mock("../../../src/tools/jobhunt/form-submit-diagnose.js", () => ({
  diagnoseDisabledSubmit: vi.fn(async () => null),
  describeCrashAfterClick: vi.fn((msg: string) => `after-click crash: ${msg}`),
}));

vi.mock("../../../src/tools/jobhunt/held-submit.js", () => ({
  SUBMIT_CONFIRM_TIMEOUT_MS: 5_000,
  awaitSubmitOutcome: vi.fn(async () => ({ kind: "confirmed", evidence: "thank you" })),
  holdForEmailCode: vi.fn(),
}));

import { submitApplicationForm } from "../../../src/tools/jobhunt/form-runner.js";

const ALL_VENDORS: readonly CaptchaVendor[] = [
  "recaptcha-enterprise",
  "turnstile",
  "hcaptcha",
  "friendly-captcha",
  "datadome",
];

const ENT = "https://www.google.com/recaptcha/enterprise.js?render=6Lc";
const INVISIBLE_ANCHOR = "https://www.recaptcha.net/recaptcha/enterprise/anchor?ar=1&k=x&size=invisible";

const PROFILE = {
  fullName: "Ada Lovelace",
  email: "ada@example.com",
} as unknown as ApplyProfile;

describe("T-130: preSubmitBotCheckVerdict (pure, no browser)", () => {
  it.each<[string, CaptchaProbeResult]>([
    ["no vendor with visibleChallenge=false", { vendor: null, invisibleOnly: false, visibleChallenge: "false" }],
    ["invisible-only reCAPTCHA Enterprise", { vendor: "recaptcha-enterprise", invisibleOnly: true, visibleChallenge: "false" }],
    ["invisible-only hCaptcha (future T-116)", { vendor: "hcaptcha", invisibleOnly: true, visibleChallenge: "false" }],
    ["invisible-only Turnstile", { vendor: "turnstile", invisibleOnly: true, visibleChallenge: "false" }],
  ])("returns 'click' for %s", (_label, probe) => {
    expect(preSubmitBotCheckVerdict(probe)).toBe("click");
  });

  it.each(ALL_VENDORS)("refuses and names %s when visibleChallenge is 'true'", (vendor) => {
    const verdict = preSubmitBotCheckVerdict({ vendor, invisibleOnly: false, visibleChallenge: "true" });
    expect(verdict).not.toBe("click");
    expect(verdict).toContain(VENDOR_LABEL[vendor]);
    expect(verdict).toContain("visibleChallenge=true");
  });

  it("refuses and names the vendor even if invisibleOnly=true contradicts visibleChallenge='true'", () => {
    const verdict = preSubmitBotCheckVerdict({
      vendor: "recaptcha-enterprise",
      invisibleOnly: true,
      visibleChallenge: "true",
    });
    expect(verdict).not.toBe("click");
    expect(verdict).toContain(VENDOR_LABEL["recaptcha-enterprise"]);
  });

  it.each(ALL_VENDORS)("refuses and names %s when visibleChallenge is 'unknown'", (vendor) => {
    const verdict = preSubmitBotCheckVerdict({ vendor, invisibleOnly: false, visibleChallenge: "unknown" });
    expect(verdict).not.toBe("click");
    expect(verdict).toContain(VENDOR_LABEL[vendor]);
    expect(verdict).toContain("visibleChallenge=unknown");
  });

  it.each(ALL_VENDORS)("refuses and names %s when visibleChallenge='false' but invisibleOnly=false", (vendor) => {
    const verdict = preSubmitBotCheckVerdict({ vendor, invisibleOnly: false, visibleChallenge: "false" });
    expect(verdict).not.toBe("click");
    expect(verdict).toContain(VENDOR_LABEL[vendor]);
  });

  it.each<[string, CaptchaProbeResult | null | undefined, unknown]>([
    ["no vendor with visibleChallenge=true", { vendor: null, invisibleOnly: false, visibleChallenge: "true" }, undefined],
    ["no vendor with visibleChallenge=unknown", { vendor: null, invisibleOnly: false, visibleChallenge: "unknown" }, undefined],
    ["null probe result", null, undefined],
    ["undefined probe result", undefined, undefined],
    ["probe threw an Error", null, new Error("Execution context destroyed")],
    ["probe threw a string", null, "target closed"],
  ])("fails closed for %s", (_label, probe, err) => {
    const verdict = preSubmitBotCheckVerdict(probe, err);
    expect(verdict).not.toBe("click");
    expect(verdict.toLowerCase()).toContain("unknown");
    if (err instanceof Error) expect(verdict).toContain(err.message);
    if (typeof err === "string") expect(verdict).toContain(err);
  });
});

describe("T-130: checkPreSubmitBotCheck (probe wrapper with timeout)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("caps probe wait at LATE_INJECT_MS plus 2 s", () => {
    expect(PRE_SUBMIT_PROBE_TIMEOUT_MS).toBe(LATE_INJECT_MS + 2_000);
  });

  it("returns 'click' when the probe finds no vendor and visibleChallenge='false'", async () => {
    const verdict = await checkPreSubmitBotCheck(fakePage as never, async () => ({
      vendor: null,
      invisibleOnly: false,
      visibleChallenge: "false",
    }));
    expect(verdict).toBe("click");
  });

  it("returns a hand-off reason naming the vendor when visible challenge appears", async () => {
    const verdict = await checkPreSubmitBotCheck(fakePage as never, async () => ({
      vendor: "turnstile",
      invisibleOnly: false,
      visibleChallenge: "true",
    }));
    expect(verdict).not.toBe("click");
    expect(verdict).toContain(VENDOR_LABEL.turnstile);
  });

  it("fails closed when the probe throws synchronously or rejects", async () => {
    const syncVerdict = await checkPreSubmitBotCheck(fakePage as never, () => {
      throw new Error("sync boom");
    });
    expect(syncVerdict).not.toBe("click");
    expect(syncVerdict).toContain("sync boom");

    const asyncVerdict = await checkPreSubmitBotCheck(fakePage as never, async () => {
      throw new Error("async boom");
    });
    expect(asyncVerdict).not.toBe("click");
    expect(asyncVerdict).toContain("async boom");
  });

  it("fails closed when the probe hangs past PRE_SUBMIT_PROBE_TIMEOUT_MS", async () => {
    vi.useFakeTimers();
    const promise = checkPreSubmitBotCheck(
      fakePage as never,
      () => new Promise<CaptchaProbeResult>(() => undefined),
    );
    await vi.advanceTimersByTimeAsync(PRE_SUBMIT_PROBE_TIMEOUT_MS);
    const verdict = await promise;
    expect(verdict).not.toBe("click");
    expect(verdict).toContain(`timed out after ${PRE_SUBMIT_PROBE_TIMEOUT_MS}ms`);
  });
});

describe("T-130: submitApplicationForm re-checks bot check after dryRun and before button.click", () => {
  beforeEach(() => {
    events.length = 0;
    fakeButton.click.mockClear();
    fakePage.evaluate.mockClear();
    fakeBrowser.close.mockClear();
    nextProbeResponse = { refs: [], enterpriseGlobal: false, frames: [], hosts: [] };
  });

  it("dryRun returns before the pre-submit probe and never clicks", async () => {
    nextProbeResponse = {
      refs: ["https://challenges.cloudflare.com/turnstile/v0/api.js", "cf-turnstile "],
      enterpriseGlobal: false,
      frames: [],
      hosts: [{ isRecaptcha: false, dataSize: "", hasInvisibleAnchor: false, shown: true }],
    };

    const result = await submitApplicationForm(
      "https://jobs.ashbyhq.com/acme/role-1/application",
      "Acme",
      PROFILE,
      {},
      undefined,
      undefined,
      true,
    );

    expect(result).toMatchObject({ ok: true, clicked: false, confirmed: false });
    expect(events).not.toContain("probe");
    expect(events).not.toContain("click");
    expect(fakeButton.click).not.toHaveBeenCalled();
  });

  it("refuses to click and returns ok:false, clicked:false naming Turnstile when visible challenge appears", async () => {
    nextProbeResponse = {
      refs: ["https://challenges.cloudflare.com/turnstile/v0/api.js", "cf-turnstile "],
      enterpriseGlobal: false,
      frames: [],
      hosts: [{ isRecaptcha: false, dataSize: "", hasInvisibleAnchor: false, shown: true }],
    };

    const result = await submitApplicationForm(
      "https://jobs.ashbyhq.com/acme/role-1/application",
      "Acme",
      PROFILE,
      {},
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.clicked).toBe(false);
      expect(result.reason).toContain(VENDOR_LABEL.turnstile);
    }
    expect(events).toContain("probe");
    expect(events).not.toContain("click");
    expect(fakeButton.click).not.toHaveBeenCalled();
  });

  it("refuses to click and returns ok:false, clicked:false naming hCaptcha when visible challenge appears", async () => {
    nextProbeResponse = {
      refs: ["https://js.hcaptcha.com/1/api.js", "h-captcha "],
      enterpriseGlobal: false,
      frames: [],
      hosts: [{ isRecaptcha: false, dataSize: "", hasInvisibleAnchor: false, shown: true }],
    };

    const result = await submitApplicationForm(
      "https://jobs.ashbyhq.com/acme/role-1/application",
      "Acme",
      PROFILE,
      {},
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.clicked).toBe(false);
      expect(result.reason).toContain(VENDOR_LABEL.hcaptcha);
    }
    expect(fakeButton.click).not.toHaveBeenCalled();
  });

  it("refuses to click and returns ok:false, clicked:false when the probe throws", async () => {
    nextProbeResponse = new Error("Execution context was destroyed");

    const result = await submitApplicationForm(
      "https://jobs.ashbyhq.com/acme/role-1/application",
      "Acme",
      PROFILE,
      {},
    );

    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.clicked).toBe(false);
      expect(result.reason.toLowerCase()).toContain("unknown");
    }
    expect(fakeButton.click).not.toHaveBeenCalled();
  });

  it("probes before clicking and clicks when only invisible reCAPTCHA Enterprise is present", async () => {
    nextProbeResponse = {
      refs: [ENT, INVISIBLE_ANCHOR, "g-recaptcha "],
      enterpriseGlobal: true,
      frames: [
        { src: INVISIBLE_ANCHOR, shown: true },
        { src: "https://www.google.com/recaptcha/enterprise/bframe?hl=en", shown: false },
      ],
      hosts: [{ isRecaptcha: true, dataSize: "", hasInvisibleAnchor: true, shown: true }],
    };

    const result = await submitApplicationForm(
      "https://jobs.ashbyhq.com/acme/role-1/application",
      "Acme",
      PROFILE,
      {},
    );

    expect(result).toMatchObject({ ok: true, clicked: true, confirmed: true });
    expect(fakeButton.click).toHaveBeenCalledTimes(1);
    expect(events.indexOf("probe")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("probe")).toBeLessThan(events.indexOf("click"));
  });

  it("probes before clicking and clicks when no bot-check vendor is present", async () => {
    nextProbeResponse = {
      refs: [],
      enterpriseGlobal: false,
      frames: [],
      hosts: [],
    };

    const result = await submitApplicationForm(
      "https://jobs.ashbyhq.com/acme/role-1/application",
      "Acme",
      PROFILE,
      {},
    );

    expect(result).toMatchObject({ ok: true, clicked: true, confirmed: true });
    expect(fakeButton.click).toHaveBeenCalledTimes(1);
    expect(events.indexOf("probe")).toBeGreaterThanOrEqual(0);
    expect(events.indexOf("probe")).toBeLessThan(events.indexOf("click"));
  });
});
