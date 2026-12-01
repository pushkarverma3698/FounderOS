/**
 * Code relay (T-30): extraction, deny list, single use, expiry, flag both ways, phone secret, and no code in any log.
 */
import { describe, it, expect, vi, beforeEach } from "vitest";

const logged: unknown[] = [];
vi.mock("../../../src/infra/logger.js", () => {
  const rec = (...a: unknown[]) => void logged.push(a);
  const l: Record<string, unknown> = { info: rec, warn: rec, error: rec, debug: rec };
  l["child"] = () => l;
  return { logger: l, childLogger: () => l };
});

import { extractCode, denyReason, PhoneInbox, UsedCodes } from "../../../src/mcp/code-relay-core.js";
import { callCodeRelayTool, codeRelayEnabled, handlePhoneSms, type CodeRelayDeps } from "../../../src/mcp/code-relay.js";
import { hubTools } from "../../../src/mcp/hub-server.js";

const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content.map((c) => c.text).join("\n");
const isError = (r: unknown) => (r as { isError?: boolean }).isError === true;

const mail = (from: string, body: string) => `1. From: ${from} · 2026-12-01\n   Subject: Your login code\n   ${body}`;

function harness(o: { mail?: string | null; start?: number } = {}) {
  let t = o.start ?? 1_000_000;
  const notices: string[] = [];
  const inbox = new PhoneInbox(() => t);
  const used = new UsedCodes(() => t);
  const deps: Partial<CodeRelayDeps> = {
    readMail: async () => o.mail ?? null,
    inbox,
    used,
    now: () => t,
    sleep: async (ms) => void (t += ms),
    notify: async (h) => void notices.push(h),
  };
  return { deps, notices, inbox, used, advance: (ms: number) => (t += ms) };
}

beforeEach(() => void (logged.length = 0));

describe("extractCode", () => {
  it("finds codes near code words and ignores other numbers", () => {
    expect(extractCode("Your Notion verification code is 482913. Valid 10 minutes.")).toBe("482913");
    expect(extractCode("Use OTP 7731 to log in")).toBe("7731");
    expect(extractCode("482-913 is your login code")).toBe("482913");
    expect(extractCode("Order 12 shipped on 2026")).toBeNull();
  });
});

describe("denyReason", () => {
  it("refuses banks, UPI, wallets, government, Google and Anthropic by service name", () => {
    for (const s of ["HDFC Bank", "UPI", "Paytm", "PhonePe wallet", "Aadhaar", "Income Tax", "Google", "Anthropic", "Claude", "DigiD"]) {
      expect(denyReason(s), s).not.toBeNull();
    }
  });
  it("refuses by sender domain even when the service name looks fine", () => {
    for (const f of ["Security <no-reply@accounts.google.com>", "x@mail.anthropic.com", "alerts@mybank.co.in", "otp@incometax.gov.in", "a@paypal.com"]) {
      expect(denyReason("Notion", f), f).not.toBeNull();
    }
  });
  it("allows an ordinary service", () => {
    expect(denyReason("Notion", "Notion <notify@mail.notion.so>")).toBeNull();
  });
});

describe("payment markers", () => {
  it("refuses a transaction OTP from an unlisted bank at phone intake", () => {
    const inbox = new PhoneInbox();
    expect(inbox.push("Your OTP for INR 4,999 txn on card ending 1234 at AMAZON is 482913")).toBe("denied");
    expect(denyReason("amazon", "", "Your OTP for INR 4,999 txn on card ending 1234 at AMAZON is 482913")).not.toBeNull();
  });

  it("does not return a Gmail block with payment markers", async () => {
    const h = harness({ mail: mail("Shop <no-reply@shop.example.com>", "Confirm this transaction of \u20b9499. Your code is 482913.") });
    expect(isError(await callCodeRelayTool("wait_for_code", { service: "Shop" }, h.deps))).toBe(true);
  });

  it("still accepts a plain login code", () => {
    expect(new PhoneInbox().push("Your Notion login code is 482913")).toBe(true);
  });
});

describe("wait_for_code", () => {
  it("returns a mail code once, sends a notice without the code, and refuses a second use", async () => {
    const h = harness({ mail: mail("Notion <notify@mail.notion.so>", "Your verification code is 482913.") });
    const first = await callCodeRelayTool("wait_for_code", { service: "Notion" }, h.deps);
    expect(text(first)).toBe("482913");
    expect(h.notices).toHaveLength(1);
    expect(h.notices[0]).toMatch(/gmail/);
    expect(h.notices[0]).toMatch(/Notion/);
    expect(h.notices[0]).not.toContain("482913");
    const second = await callCodeRelayTool("wait_for_code", { service: "Notion" }, h.deps);
    expect(isError(second)).toBe(true);
    expect(text(second)).not.toContain("482913");
  });

  it("falls back to the phone, and the phone code is single use", async () => {
    const h = harness();
    expect(h.inbox.push("Notion: your code is 905512")).toBe(true);
    expect(text(await callCodeRelayTool("wait_for_code", { service: "notion" }, h.deps))).toBe("905512");
    expect(isError(await callCodeRelayTool("wait_for_code", { service: "notion" }, h.deps))).toBe(true);
  });

  it("refuses a denied service and skips a denied sender", async () => {
    const h = harness({ mail: mail("Google <no-reply@accounts.google.com>", "Your verification code is 111222.") });
    expect(isError(await callCodeRelayTool("wait_for_code", { service: "Google" }, h.deps))).toBe(true);
    const r = await callCodeRelayTool("wait_for_code", { service: "Notion" }, h.deps);
    expect(isError(r)).toBe(true);
    expect(h.notices).toHaveLength(0);
  });

  it("does not return an expired phone code", async () => {
    const h = harness();
    h.inbox.push("Notion code 335577");
    h.advance(11 * 60_000);
    expect(isError(await callCodeRelayTool("wait_for_code", { service: "Notion", minutes: 10 }, h.deps))).toBe(true);
  });

  it("times out after the wait window instead of hanging", async () => {
    const h = harness();
    const r = await callCodeRelayTool("wait_for_code", { service: "Notion" }, h.deps);
    expect(text(r)).toMatch(/60 s/);
  });

  it("one-time code is handed to two concurrent callers", async () => {
    const h = harness({ mail: mail("Notion <n@notion.so>", "Your code is 135790") });
    const gate = new Promise<void>((r) => setTimeout(r, 5));
    const deps = { ...h.deps, notify: async (html: string) => { h.notices.push(html); await gate; } };
    const [a, b] = await Promise.all([
      callCodeRelayTool("wait_for_code", { service: "Notion" }, deps),
      callCodeRelayTool("wait_for_code", { service: "Notion" }, deps),
    ]);
    expect([a, b].filter((r) => !isError(r))).toHaveLength(1);
    expect(h.notices).toHaveLength(1);
  });

  it("releases the code when the notice fails, and hands it out once afterwards", async () => {
    const h = harness({ mail: mail("Notion <n@notion.so>", "Your code is 135791") });
    const bad = await callCodeRelayTool("wait_for_code", { service: "Notion" }, { ...h.deps, notify: async () => { throw new Error("tg down"); } });
    expect(isError(bad)).toBe(true);
    const [c, d] = await Promise.all([
      callCodeRelayTool("wait_for_code", { service: "Notion" }, h.deps),
      callCodeRelayTool("wait_for_code", { service: "Notion" }, h.deps),
    ]);
    expect([c, d].filter((r) => !isError(r))).toHaveLength(1);
  });

  it("withholds the code when the notice cannot be sent", async () => {
    const h = harness({ mail: mail("Notion <n@notion.so>", "Your code is 246810") });
    const r = await callCodeRelayTool("wait_for_code", { service: "Notion" }, { ...h.deps, notify: async () => { throw new Error("tg down"); } });
    expect(isError(r)).toBe(true);
    expect(text(r)).not.toContain("246810");
  });

  it("never gives the code to the logger", async () => {
    const h = harness({ mail: mail("Notion <n@notion.so>", "Your code is 864209") });
    await callCodeRelayTool("wait_for_code", { service: "Notion" }, h.deps);
    h.inbox.push("Linear code 997755");
    await callCodeRelayTool("wait_for_code", { service: "Linear" }, h.deps);
    expect(logged.length).toBeGreaterThan(0);
    const dump = JSON.stringify(logged);
    expect(dump).not.toContain("864209");
    expect(dump).not.toContain("997755");
  });
});

describe("flag and phone endpoint", () => {
  it("is off by default and in brain scope; the tool is listed only when on", () => {
    expect(codeRelayEnabled("all", {})).toBe(false);
    expect(codeRelayEnabled("brain", { CODE_RELAY_ENABLED: "1" })).toBe(false);
    expect(codeRelayEnabled("all", { CODE_RELAY_ENABLED: "1" })).toBe(true);
    expect(hubTools("all", false, false).map((t) => t.name)).not.toContain("wait_for_code");
    expect(hubTools("all", false, true).map((t) => t.name)).toContain("wait_for_code");
    expect(hubTools("brain", false, true).map((t) => t.name)).not.toContain("wait_for_code");
  });

  const SECRET = "s".repeat(40);
  const on = { CODE_RELAY_ENABLED: "1", CODE_RELAY_PHONE_SECRET: SECRET };
  it("accepts a push only with the secret, constant-time, and only when enabled", () => {
    const inbox = new PhoneInbox();
    expect(handlePhoneSms(SECRET, '{"text":"Notion code 135790"}', {}, inbox)).toBe(404);
    expect(handlePhoneSms(undefined, "x", on, inbox)).toBe(401);
    expect(handlePhoneSms("wrong", "x", on, inbox)).toBe(401);
    expect(handlePhoneSms(SECRET, '{"text":"Notion code 135790"}', on, inbox)).toBe(204);
    expect(handlePhoneSms(SECRET, "no digits here", on, inbox)).toBe(422);
    expect(handlePhoneSms(SECRET, "HDFC Bank OTP 556677", on, inbox)).toBe(422);
  });
});
