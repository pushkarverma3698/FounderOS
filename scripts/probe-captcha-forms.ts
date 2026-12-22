/**
 * T-122 dry-run: print the bot-check probe facts for live application forms. Never clicks Submit, never solves a captcha.
 *   node --import tsx/esm scripts/probe-captcha-forms.ts <form-url> [<form-url> ...]
 * Per form: vendor, invisibleOnly, visibleChallenge (true/false/unknown), the flag as this process reads it, and the lane
 * the probe facts would give (auto-eligible vs hand_off).
 */
import { chromium } from "playwright";
import { invisibleAutosendOn, probeCaptchaDetails } from "../src/tools/jobhunt/captcha-detect.js";

const urls = process.argv.slice(2).filter((a) => /^https?:\/\//.test(a));
if (urls.length === 0) {
  console.error("usage: probe-captcha-forms.ts <form-url> ...");
  process.exit(2);
}
const flagOn = invisibleAutosendOn();
const executablePath = process.env.PLAYWRIGHT_CHROMIUM_PATH;
const browser = await chromium.launch({ headless: true, ...(executablePath ? { executablePath } : {}) });
console.log("url | vendor | invisibleOnly | visibleChallenge | flag | lane");
for (const url of urls) {
  const page = await browser.newPage();
  try {
    await page.goto(url, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForLoadState("networkidle", { timeout: 10_000 }).catch(() => undefined); // allow-failopen: a busy page is probed as loaded.
    const r = await probeCaptchaDetails(page);
    const lane = r.vendor === null ? "no bot check" : r.invisibleOnly && flagOn ? "auto-eligible" : "hand_off";
    console.log(`${url} | ${r.vendor ?? "none"} | ${r.invisibleOnly} | ${r.visibleChallenge} | ${flagOn ? "on" : "off"} | ${lane}`);
  } catch (e) {
    console.log(`${url} | ERROR ${(e as Error).message.split("\n")[0]}`);
  } finally {
    await page.close();
  }
}
await browser.close();
