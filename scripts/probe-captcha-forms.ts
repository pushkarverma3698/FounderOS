/**
 * T-122 / T-129 dry-run: print bot-check probe facts for live application forms.
 * Never clicks Submit, never clicks a widget, never solves a captcha.
 *   node --import tsx/esm scripts/probe-captcha-forms.ts <form-url> [<form-url> ...]
 */
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { chromium, type Page } from "playwright";
import {
  invisibleAutosendOn,
  LATE_INJECT_MS,
  probeCaptchaDetails,
  type CaptchaVendor,
  type CaptchaVisibility,
} from "../src/tools/jobhunt/captcha-detect.js";

export type TurnstileMode = "managed" | "interaction-only" | "execute" | "unknown";

export interface TurnstileDomSnapshot {
  readonly appearances: readonly string[];
  readonly executions: readonly string[];
  readonly renderScripts: readonly string[];
  readonly hasToken: boolean;
}

export interface TurnstileProbeFacts {
  readonly mode: TurnstileMode;
  readonly hasToken: boolean;
}

export interface FormProbeRow {
  readonly url: string;
  readonly vendor: CaptchaVendor | null;
  readonly invisibleOnly: boolean;
  readonly visibleChallengeAtLoad: CaptchaVisibility;
  readonly turnstileMode: TurnstileMode | "n/a";
  readonly visibleChallengeAfterFill: CaptchaVisibility | "n/a";
  readonly turnstileToken: boolean | "n/a";
  readonly flagOn: boolean;
  readonly lane: "no bot check" | "auto-eligible" | "hand_off";
}

export const PROBE_TABLE_HEADER =
  "url | vendor | invisibleOnly | visibleChallengeAtLoad | turnstileMode | visibleChallengeAfterFill | turnstileToken | flag | lane";

/** Passively records appearance/execution options passed to turnstile.render without altering behavior. */
export const TURNSTILE_INIT_HOOK = `(() => {
  const calls = [];
  window.__probeTurnstileCalls = calls;
  const wrap = (ts) => {
    if (!ts || typeof ts.render !== "function" || ts.render.__probeWrapped) return ts;
    const orig = ts.render.bind(ts);
    const wrapped = function (container, options) {
      if (options && typeof options === "object") {
        calls.push({
          appearance: typeof options.appearance === "string" ? options.appearance : "",
          execution: typeof options.execution === "string" ? options.execution : "",
        });
      }
      return orig(container, options);
    };
    wrapped.__probeWrapped = true;
    ts.render = wrapped;
    return ts;
  };
  let current = wrap(window.turnstile);
  try {
    Object.defineProperty(window, "turnstile", {
      configurable: true,
      get() { return current; },
      set(val) { current = wrap(val); },
    });
  } catch { /* allow-failopen: non-configurable window.turnstile is still read via attributes/scripts */ }
})()`;

/** Collects Turnstile mode attributes, captured render calls, inline render scripts, and token presence (open shadow roots included). */
export const TURNSTILE_READ_DOM = `(() => {
  const roots = [document];
  for (let i = 0; i < roots.length; i++) {
    const els = roots[i].querySelectorAll("*");
    for (const el of els) {
      if (el.shadowRoot && !roots.includes(el.shadowRoot)) roots.push(el.shadowRoot);
    }
  }
  const queryAll = (sel) => roots.flatMap((r) => Array.from(r.querySelectorAll(sel)));
  const appearances = [];
  const executions = [];
  for (const el of queryAll("[data-appearance], [data-execution]")) {
    const app = el.getAttribute("data-appearance");
    const exe = el.getAttribute("data-execution");
    if (app) appearances.push(app);
    if (exe) executions.push(exe);
  }
  const calls = Array.isArray(window.__probeTurnstileCalls) ? window.__probeTurnstileCalls : [];
  for (const c of calls) {
    if (c && c.appearance) appearances.push(String(c.appearance));
    if (c && c.execution) executions.push(String(c.execution));
  }
  const renderScripts = queryAll("script")
    .map((s) => s.textContent || "")
    .filter((t) => /turnstile\\.render\\s*\\(/i.test(t));
  const hasToken = queryAll('input[name="cf-turnstile-response"], textarea[name="cf-turnstile-response"]')
    .some((el) => typeof el.value === "string" && el.value.trim().length > 0);
  return { appearances, executions, renderScripts, hasToken };
})()`;

/** Fills visible non-captcha, non-submit form controls via DOM events without ever clicking Submit or any widget. */
export const FILL_FORM_NO_CLICK = `(() => {
  const synthEmail = ["probe", "example.invalid"].join("@");
  const skip = /turnstile|captcha/i;
  const controls = document.querySelectorAll("input, textarea, select");
  let filled = 0;
  for (const el of controls) {
    if (el.disabled || el.readOnly) continue;
    const tag = (el.tagName || "").toUpperCase();
    const type = (el.getAttribute("type") || "").toLowerCase();
    const meta = (el.getAttribute("name") || "") + " " + (el.id || "");
    if (skip.test(meta)) continue;
    if (tag === "SELECT") {
      if (el.options && el.options.length > 1 && el.selectedIndex <= 0) {
        el.selectedIndex = 1;
        el.dispatchEvent(new Event("change", { bubbles: true }));
        filled += 1;
      }
      continue;
    }
    if (["hidden", "submit", "button", "reset", "image", "file", "checkbox", "radio"].includes(type)) continue;
    if (typeof el.value === "string" && el.value.trim().length > 0) continue;
    el.value = type === "email" ? synthEmail : type === "url" ? "https://example.invalid" : type === "number" ? "1" : "Probe Applicant";
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
    filled += 1;
  }
  return filled;
})()`;

function extractScriptOption(scripts: readonly string[], key: "appearance" | "execution"): string[] {
  const re = new RegExp(`["']?${key}["']?\\s*:\\s*["']([^"']+)["']`, "gi");
  const found: string[] = [];
  for (const script of scripts) {
    if (!/turnstile\.render\s*\(/i.test(script)) continue;
    re.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = re.exec(script)) !== null) {
      if (match[1]) found.push(match[1]);
    }
  }
  return found;
}

/** Pure classifier mapping collected Turnstile attributes/render options to a normalized mode. */
export function parseTurnstileMode(snapshot: Pick<TurnstileDomSnapshot, "appearances" | "executions" | "renderScripts">): TurnstileMode {
  const appearances = [...snapshot.appearances, ...extractScriptOption(snapshot.renderScripts, "appearance")]
    .map((v) => v.trim().toLowerCase());
  const executions = [...snapshot.executions, ...extractScriptOption(snapshot.renderScripts, "execution")]
    .map((v) => v.trim().toLowerCase());
  if (appearances.includes("interaction-only")) return "interaction-only";
  if (appearances.includes("execute") || executions.includes("execute")) return "execute";
  if (appearances.includes("always") || appearances.includes("managed") || executions.includes("render")) return "managed";
  return "unknown";
}

/** Pure classifier for the Turnstile DOM snapshot. */
export function classifyTurnstileDom(snapshot: TurnstileDomSnapshot | null | undefined): TurnstileProbeFacts {
  if (!snapshot) return { mode: "unknown", hasToken: false };
  return { mode: parseTurnstileMode(snapshot), hasToken: snapshot.hasToken === true };
}

async function readTurnstileDetails(page: Page): Promise<TurnstileProbeFacts> {
  // allow-failopen: unreadable Turnstile metadata reports mode=unknown and hasToken=false.
  const raw = (await page.evaluate(TURNSTILE_READ_DOM).catch(() => null)) as TurnstileDomSnapshot | null;
  return classifyTurnstileDom(raw);
}

/** Probe a single already-loaded page: for Turnstile, fills non-submit fields without clicking and re-probes. */
export async function probeCaptchaForm(page: Page, url: string, flagOn: boolean): Promise<FormProbeRow> {
  const atLoad = await probeCaptchaDetails(page);
  const lane: FormProbeRow["lane"] =
    atLoad.vendor === null ? "no bot check" : atLoad.invisibleOnly && flagOn ? "auto-eligible" : "hand_off";
  if (atLoad.vendor !== "turnstile") {
    return {
      url,
      vendor: atLoad.vendor,
      invisibleOnly: atLoad.invisibleOnly,
      visibleChallengeAtLoad: atLoad.visibleChallenge,
      turnstileMode: "n/a",
      visibleChallengeAfterFill: "n/a",
      turnstileToken: "n/a",
      flagOn,
      lane,
    };
  }
  const tsAtLoad = await readTurnstileDetails(page);
  // allow-failopen: a page that refuses synthetic fill is still re-probed as-is.
  await page.evaluate(FILL_FORM_NO_CLICK).catch(() => 0);
  // allow-failopen: a closed page skips the post-fill settle wait.
  await page.waitForTimeout(LATE_INJECT_MS).catch(() => undefined);
  const afterFill = await probeCaptchaDetails(page);
  const tsAfterFill = await readTurnstileDetails(page);
  const mode = tsAfterFill.mode !== "unknown" ? tsAfterFill.mode : tsAtLoad.mode;
  return {
    url,
    vendor: atLoad.vendor,
    invisibleOnly: atLoad.invisibleOnly,
    visibleChallengeAtLoad: atLoad.visibleChallenge,
    turnstileMode: mode,
    visibleChallengeAfterFill: afterFill.visibleChallenge,
    turnstileToken: tsAfterFill.hasToken,
    flagOn,
    lane,
  };
}

export function formatProbeRow(row: FormProbeRow): string {
  return [
    row.url,
    row.vendor ?? "none",
    row.invisibleOnly,
    row.visibleChallengeAtLoad,
    row.turnstileMode,
    row.visibleChallengeAfterFill,
    row.turnstileToken,
    row.flagOn ? "on" : "off",
    row.lane,
  ].join(" | ");
}

async function main(): Promise<void> {
  const urls = process.argv.slice(2).filter((a) => /^https?:\/\//.test(a));
  if (urls.length === 0) {
    console.error("usage: probe-captcha-forms.ts <form-url> ...");
    process.exit(2);
  }
  const flagOn = invisibleAutosendOn();
  const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
  const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
  console.log(PROBE_TABLE_HEADER);
  for (const url of urls) {
    const page = await browser.newPage();
    try {
      await page.addInitScript(TURNSTILE_INIT_HOOK);
      await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
      await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined); // allow-failopen: a busy page is probed as loaded.
      console.log(formatProbeRow(await probeCaptchaForm(page, url, flagOn)));
    } catch (e) {
      console.log(`${url} | ERROR ${(e as Error).message.split("\n")[0]}`);
    } finally {
      await page.close();
    }
  }
  await browser.close();
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  await main();
}
