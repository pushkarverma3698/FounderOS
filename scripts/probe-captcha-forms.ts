/**
 * T-122 / T-129 dry-run: print the bot-check probe facts for live application forms. Never clicks Submit, never solves a
 * captcha, never clicks a widget. The form is filled with throwaway text only to see whether a challenge appears.
 *   node --import tsx/esm scripts/probe-captcha-forms.ts <form-url> [<form-url> ...]
 * Per form: vendor, invisibleOnly, passiveTurnstile, visibleChallenge at load and after fill, the Turnstile frame
 * (size, shown) read through Playwright frames (they see iframes inside shadow roots), whether a token came back
 * without a click, the flag as this process reads it, and the lane the facts would give.
 */
import { chromium, type Page } from "playwright";
import { invisibleAutosendOn, probeCaptchaDetails, type CaptchaProbeResult } from "../src/tools/jobhunt/captcha-detect.js";

const urls = process.argv.slice(2).filter((a) => /^https?:\/\//.test(a));
if (urls.length === 0) {
  console.error("usage: probe-captcha-forms.ts <form-url> ...");
  process.exit(2);
}

export function laneOf(r: CaptchaProbeResult, invisibleFlag: boolean): string {
  if (r.vendor === null) return "no bot check";
  return r.invisibleOnly && invisibleFlag ? "auto-eligible" : "hand_off"; // Turnstile always hands off (T-129: no lever)
}

/** Turnstile iframes as Playwright sees them (shadow roots included): size and whether on screen. */
async function turnstileFrames(page: Page): Promise<string> {
  const out: string[] = [];
  for (const f of page.frames()) {
    if (!/challenges\.cloudflare\.com/.test(f.url())) continue;
    const box = await (await f.frameElement().catch(() => null))?.boundingBox().catch(() => null);
    out.push(box ? `${Math.round(box.width)}x${Math.round(box.height)}` : "no-box");
  }
  return out.length ? out.join(",") : "none";
}

/** Declared mode from the host element or the script URL, when the page states one. */
async function turnstileMode(page: Page): Promise<string> {
  return page
    .evaluate(`(() => {
      const h = document.querySelector(".cf-turnstile, [data-sitekey]");
      const a = h && (h.getAttribute("data-appearance") || h.getAttribute("data-size"));
      const s = Array.from(document.querySelectorAll("script[src*='turnstile']")).map((e) => e.getAttribute("src")).join(" ");
      return (a ? "appearance=" + a : "appearance=unset") + (/render=explicit/.test(s) ? " explicit" : "");
    })()`)
    .then(String)
    .catch(() => "unreadable"); // allow-failopen: a dry-run probe reports "unreadable".
}

async function token(page: Page): Promise<string> {
  const v = await page
    .evaluate(`(() => { const i = document.querySelector('input[name="cf-turnstile-response"]'); return i ? (i.value ? "yes" : "empty") : "no-field"; })()`)
    .catch(() => "unreadable"); // allow-failopen: a dry-run probe reports "unreadable".
  return String(v);
}

/** Fill every empty visible text-like field with throwaway text. Nothing is submitted or clicked except nothing. */
async function fillThrowaway(page: Page): Promise<void> {
  await page.evaluate(`(() => {
    const set = (el, v) => { const p = Object.getPrototypeOf(el); Object.getOwnPropertyDescriptor(p, "value").set.call(el, v); el.dispatchEvent(new Event("input", { bubbles: true })); el.dispatchEvent(new Event("change", { bubbles: true })); };
    document.querySelectorAll("input, textarea").forEach((el) => {
      const t = (el.getAttribute("type") || "text").toLowerCase();
      if (el.value || el.disabled || el.readOnly) return;
      if (t === "email") set(el, "probe@example.invalid");
      else if (t === "tel") set(el, "+10000000000");
      else if (["text", "url", "search", ""].includes(t) || el.tagName === "TEXTAREA") set(el, "probe");
    });
  })()`).catch(() => undefined); // allow-failopen: a page that blocks the fill is probed unfilled.
}

const invisibleFlag = invisibleAutosendOn();
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
console.log("url | vendor | mode | frame@load | visible@load | frame@fill | visible@fill | token(no click) | flag | lane");
for (const url of urls) {
  const page = await browser.newPage();
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined); // allow-failopen: a busy page is probed as loaded.
    const load = await probeCaptchaDetails(page);
    const frameLoad = await turnstileFrames(page);
    const mode = await turnstileMode(page);
    await fillThrowaway(page);
    await page.waitForTimeout(4_000);
    const fill = await probeCaptchaDetails(page);
    const frameFill = await turnstileFrames(page);
    const tok = await token(page);
    console.log(
      `${url} | ${load.vendor ?? "none"} | ${mode} | ${frameLoad} | ${load.visibleChallenge} | ${frameFill} | ${fill.visibleChallenge} | ${tok} | ${invisibleFlag ? "on" : "off"} | ${laneOf(fill, invisibleFlag)}`,
    );
  } catch (e) {
    console.log(`${url} | ERROR ${(e as Error).message.split("\n")[0]}`);
  } finally {
    await page.close();
  }
}
await browser.close();
