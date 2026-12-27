/**
 * T-92 (live pages 2026-12-11): Personio's posting /job/<id> has no inputs, its form is /job/<id>/apply; BambooHR's
 * posting renders the form inline only after "Apply for This Job". Both read as "no fillable form fields" before.
 * Fixtures are trimmed to the structure seen live, with no personal data.
 */
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { personioApplyUrl } from "../../../src/tools/jobhunt/form-personio-bamboohr.js";
import { classifyFormTarget, revealPlatformForm, scrapePageFields } from "../../../src/tools/jobhunt/form-scraper.js";

describe("Personio apply URL", () => {
  it("turns a posting URL into its /apply form URL and keeps the query", () => {
    expect(personioApplyUrl("https://acme.jobs.personio.com/job/123?language=en")).toBe(
      "https://acme.jobs.personio.com/job/123/apply?language=en",
    );
    expect(personioApplyUrl("https://acme.jobs.personio.de/job/123/")).toBe("https://acme.jobs.personio.de/job/123/apply");
  });
  it("leaves an apply URL, a listing page and other hosts alone", () => {
    const apply = "https://acme.jobs.personio.com/job/123/apply?language=en";
    expect(personioApplyUrl(apply)).toBe(apply);
    expect(personioApplyUrl("https://acme.jobs.personio.com/")).toBe("https://acme.jobs.personio.com/");
    expect(personioApplyUrl("https://example.test/job/123")).toBe("https://example.test/job/123");
  });
  it("classifyFormTarget opens the /apply page for a Personio posting", () => {
    const t = classifyFormTarget("https://acme.jobs.personio.com/job/123?language=en", "Acme");
    expect(t).toEqual({ supported: true, platform: "personio", targetUrl: "https://acme.jobs.personio.com/job/123/apply?language=en" });
  });
});

const BAMBOO_POSTING = `<!doctype html><html><body><h1>Support Specialist</h1>
  <button type="button" id="apply">Apply for This Job</button><div id="slot"></div>
  <script>document.getElementById("apply").onclick=function(){document.getElementById("slot").innerHTML=
  '<form><label for="fn">First Name</label><input id="fn" name="firstName">'+
  '<label for="ln">Last Name</label><input id="ln" name="lastName">'+
  '<label for="em">Email</label><input id="em" name="email" type="email">'+
  '<div><p data-fabric-component="BodyText">Resume*</p><div data-fabric-component="FileUpload"><input type="file" aria-label="file-input" style="display:none"></div></div></form>';};</script></body></html>`;

describe("BambooHR inline apply form (Playwright)", () => {
  let server: http.Server;
  let base: string;
  let browser: Browser | null = null;
  beforeAll(async () => {
    server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(BAMBOO_POSTING);
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", () => resolve()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      browser = await chromium.launch({ headless: true }).catch(() => chromium.launch({ headless: true, channel: "chrome" }));
    } catch {
      browser = null; // no browser installed: the Playwright case skips, as in the sibling tests
    }
  });
  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("presses Apply for This Job and scrapes name, email and CV", async () => {
    if (!browser) return;
    const page = await browser.newPage();
    await page.goto(`${base}/careers/1`);
    await revealPlatformForm(page, "bamboohr");
    const fields = await scrapePageFields(page, "bamboohr");
    expect(fields.map((f) => f.label)).toEqual(expect.arrayContaining(["First Name", "Last Name", "Email", "Resume*"]));
    expect(fields.find((f) => f.type === "file")?.selector).toMatch(/data-fos-field/);
    await page.close();
  }, 30_000);
});
