/**
 * jobs.picnic.app (2026-12 lane row, T-59): the Greenhouse-backed careers page keeps its application form in a hidden
 * MUI modal opened by an "Apply Directly" button. Three things hid it from the runner: the reveal skipped the click
 * because the page's two hidden file inputs counted as a visible form; the button text was not in the reveal list; and
 * the union locator's `.last()` picked the modal's own `<h3>Apply Now</h3>`, which is not clickable. Every fill then
 * timed out ("element is not visible") and First Name, Last Name, Email and Phone landed in "required unanswered".
 * Markup trimmed from the live page; labels carry the " *" suffix, names are fake.
 */
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ApplyProfile } from "../../../src/tools/jobhunt/apply-profile.js";
import { buildFormFillPlan, labelMatches } from "../../../src/tools/jobhunt/form-brain.js";
import { executeFormPlan } from "../../../src/tools/jobhunt/form-runner.js";
import { revealPlatformForm, scrapePageFields } from "../../../src/tools/jobhunt/form-scraper.js";

const PROFILE: ApplyProfile = { first_name: "Ada", last_name: "Lovelace", email: "ada@example.com", phone: "+31 6 12345678", answers: {} };

const FIXTURE = `<!doctype html><html><head><meta charset="utf-8"></head><body>
  <h1>Software Engineer</h1>
  <button type="button" onclick="document.getElementById('modal').style.visibility='visible'"><div>Apply Directly</div></button>
  <div id="modal" style="visibility:hidden"><h3>Apply Now</h3><form onsubmit="event.preventDefault()">
    <div><label for="r1">First Name <span>*</span></label><input id="r1" name="first_name" type="text_input" required></div>
    <div><label for="r2">Last Name <span>*</span></label><input id="r2" name="last_name" type="text_input" required></div>
    <div><label for="r3">Preferred First Name</label><input id="r3" name="preferred_name" type="text_input"></div>
    <div><label for="r4">Email <span>*</span></label><input id="r4" name="email" type="text_input" required></div>
    <div><label for="r5">Phone <span>*</span></label><input id="r5" name="phone" type="text_input" required></div>
    <input id="upload" type="file" style="display:none">
    <input id="upload2" type="file" style="display:none">
  </form></div>
</body></html>`;

describe("labels with a trailing star and a preferred name", () => {
  it("match the first-name, last-name, email and phone groups", () => {
    expect(labelMatches("First Name *", "firstName")).toBe(true);
    expect(labelMatches("Preferred First Name", "firstName")).toBe(true);
    expect(labelMatches("Last Name *", "lastName")).toBe(true);
    expect(labelMatches("Email *", "email")).toBe(true);
    expect(labelMatches("Phone *", "phone")).toBe(true);
  });
});

describe("form behind an Apply button in a hidden modal", () => {
  let server: http.Server;
  let url: string;
  let browser: Browser | undefined;

  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(FIXTURE);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
    try {
      browser = await chromium.launch({ headless: true });
    } catch (err) {
      if (!(err as Error).message.includes("Executable doesn't exist")) throw err;
    }
  });

  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("opens the modal, then fills name, email and phone and verifies each", async () => {
    if (!browser) return;
    const page = await browser.newPage();
    await page.goto(url);
    await revealPlatformForm(page, "generic");
    const fields = await scrapePageFields(page, "generic");
    const plan = buildFormFillPlan(fields, PROFILE);
    const verified = await executeFormPlan(page, plan);
    for (const label of ["First Name *", "Last Name *", "Preferred First Name", "Email *", "Phone *"]) {
      const action = plan.find((a) => a.label === label);
      expect(action?.kind, label).toBe("value");
      expect(verified.has(action!.selector), label).toBe(true);
    }
    expect(await page.locator("#r4").inputValue()).toBe("ada@example.com");
  });
});
