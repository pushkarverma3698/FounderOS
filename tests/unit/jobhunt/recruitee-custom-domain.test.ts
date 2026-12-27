/**
 * T-96: Recruitee postings on the employer's own domain (/o/<slug>) were misread. The anchor layout is trimmed from
 * the public jobs.cm.com page; careers.linkit.nl showed the hidden form#offer-application-form layout. The Stibbe and
 * CCS postings had expired (404), so the anchor layout stands for them. Names are fake.
 */
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import type { ApplyProfile } from "../../../src/tools/jobhunt/apply-profile.js";
import { routeLane } from "../../../src/tools/jobhunt/apply-lane.js";
import { buildFormFillPlan, summariseFormPlan, type ScrapedField } from "../../../src/tools/jobhunt/form-brain.js";
import { revealPlatformForm, scrapePageFields } from "../../../src/tools/jobhunt/form-scraper.js";
import { recruiteeNewCandidateUrl } from "../../../src/tools/jobhunt/recruitee-reveal.js";

const PROFILE: ApplyProfile = { first_name: "Ada", last_name: "Lovelace", email: "ada@example.test" } as ApplyProfile;
const routed = (fields: ScrapedField[], profile: ApplyProfile, resumePath?: string) =>
  routeLane({ kind: "prepared", platform: "recruitee", summary: summariseFormPlan(buildFormFillPlan(fields, profile, resumePath ? { resumePath } : {}), fields) });

describe("recruiteeNewCandidateUrl", () => {
  it("anchor layout: an /o/<slug>/c/new link opens the form, query kept", () => {
    expect(recruiteeNewCandidateUrl({ pageUrl: "https://jobs.example.test/o/risk-officer?utm_source=x", hrefs: ["/", "/o/risk-officer/c/new"], hiddenOfferForm: false }))
      .toBe("https://jobs.example.test/o/risk-officer/c/new?utm_source=x");
  });
  it("hidden-form layout: opens /c/new", () => {
    expect(recruiteeNewCandidateUrl({ pageUrl: "https://x.test/o/a/", hrefs: [], hiddenOfferForm: true })).toBe("https://x.test/o/a/c/new");
  });
  it("not a Recruitee posting: other path, no link, link to another posting or host", () => {
    expect(recruiteeNewCandidateUrl({ pageUrl: "https://x.test/careers/a", hrefs: ["/o/a/c/new"], hiddenOfferForm: true })).toBeNull();
    expect(recruiteeNewCandidateUrl({ pageUrl: "https://x.test/o/a", hrefs: ["/about"], hiddenOfferForm: false })).toBeNull();
    expect(recruiteeNewCandidateUrl({ pageUrl: "https://x.test/o/a", hrefs: ["/o/b/c/new", "https://evil.test/o/a/c/new"], hiddenOfferForm: false })).toBeNull();
  });
});

describe("required CV upload labelled 'Cv *'", () => {
  const fields: ScrapedField[] = [
    { selector: "#n", type: "text", label: "Name *", required: true },
    { selector: "#e", type: "email", label: "Email *", required: true },
    { selector: "#cv", type: "file", label: "Cv *", required: true },
  ];
  it("is filled from resumePath, not listed unanswered, and the row routes auto", () => {
    const plan = buildFormFillPlan(fields, PROFILE, { resumePath: "/tmp/cv.pdf" });
    expect(plan.find((a) => a.selector === "#cv")).toMatchObject({ kind: "file", path: "/tmp/cv.pdf" });
    expect(summariseFormPlan(plan, fields).requiredUnanswered).toEqual([]);
    expect(routed(fields, PROFILE, "/tmp/cv.pdf").lane).toBe("auto");
  });
  it("without a resume file it is needs_you naming Cv", () => {
    const v = routed(fields, PROFILE);
    expect(v.lane).toBe("needs_you");
    expect(v.reason).toContain("Cv *");
  });
});

describe("routeLane never says auto for a misread form", () => {
  const base = { total: 1, filledLabels: [], filledAnswers: [], unanswered: [], requiredUnanswered: [], hasCaptcha: false, readyToSubmit: true };
  it("filled=0 is needs_you", () => {
    const v = routeLane({ kind: "prepared", platform: "recruitee", summary: { ...base, filled: 0 } });
    expect(v.lane).toBe("needs_you");
    expect(v.reason).toMatch(/0 of 1/);
  });
  it("an optional email or name field left empty, or an optional CV field left empty, is needs_you naming it", () => {
    const fields: ScrapedField[] = [
      { selector: "#n", type: "text", label: "Name", required: false },
      { selector: "#e", type: "email", label: "Email", required: false },
      { selector: "#cv", type: "file", label: "Cv", required: false },
      { selector: "#x", type: "text", label: "Fun fact", required: false },
    ];
    const noEmail = { first_name: "Ada", last_name: "L", answers: {} } as unknown as ApplyProfile;
    const v = routed(fields, noEmail, "/tmp/cv.pdf");
    expect(v.lane).toBe("needs_you");
    expect(v.reason).toMatch(/email \(Email\) not filled/);
    const v2 = routed(fields, PROFILE);
    expect(v2.lane).toBe("needs_you");
    expect(v2.reason).toMatch(/CV upload \(Cv\) not filled/);
    expect(routed(fields, PROFILE, "/tmp/cv.pdf").lane).toBe("auto");
  });
});

const FORM = `<form id="candidateForm" onsubmit="event.preventDefault()">
  <label for="n">Name *</label><input id="n" name="candidate.name" type="text" required>
  <label for="e">Email *</label><input id="e" name="candidate.email" type="email" required>
  <label for="c">Cv *</label><input id="c" name="candidate.cv" type="file" required></form>`;
const POSTING = `<!doctype html><body><h1>Risk officer</h1><a href="/o/risk-officer/c/new" class="router-link"><button class="button">Apply now</button></a></body>`;

describe("anchor-layout posting on a custom domain (jobs.cm.com shape)", () => {
  let server: http.Server;
  let base: string;
  let browser: Browser | undefined;
  beforeAll(async () => {
    server = http.createServer((req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(req.url?.startsWith("/o/risk-officer/c/new") ? `<!doctype html><body>${FORM}</body>` : POSTING);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    try {
      browser = await chromium.launch({ headless: true });
    } catch (err) {
      if (!(err as Error).message.includes("Executable doesn't exist")) throw err;
    }
  });
  afterAll(async () => {
    await browser?.close();
    await new Promise<void>((r) => server.close(() => r()));
  });
  it("lands on /c/new and scrapes name, email and the CV file field", async () => {
    if (!browser) return;
    const page = await browser.newPage();
    await page.goto(`${base}/o/risk-officer`);
    await revealPlatformForm(page, "generic");
    expect(new URL(page.url()).pathname).toBe("/o/risk-officer/c/new");
    const fields = await scrapePageFields(page, "generic");
    expect(fields.map((f) => f.type).sort()).toEqual(["email", "file", "text"]);
  });
});
