/**
 * T-67: an error AFTER the Submit click must not read as "nothing was sent".
 * The click went out, so the result is clicked:true, confirmed:false (unconfirmed),
 * never ok:false (which apply-auto-send moves to hand-off and invites a repeat send).
 */
import * as fs from "node:fs/promises";
import * as http from "node:http";
import type { AddressInfo } from "node:net";
import * as os from "node:os";
import * as path from "node:path";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/tools/jobhunt/held-submit.js", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../../../src/tools/jobhunt/held-submit.js")>();
  return {
    ...actual,
    awaitSubmitOutcome: vi.fn(async () => {
      throw new Error("page.screenshot: Target closed");
    }),
  };
});

import { parseApplyProfile } from "../../../src/tools/jobhunt/apply-profile.js";
import { canLaunchBrowser } from "../../helpers/browser.js";
import { submitApplicationForm } from "../../../src/tools/jobhunt/form-runner.js";

const FORM_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>Acme AI Application</title></head><body>
<form id="application-form" onsubmit="event.preventDefault()">
  <label for="first_name">First Name *</label><input id="first_name" name="first_name" type="text" required />
  <label for="last_name">Last Name *</label><input id="last_name" name="last_name" type="text" required />
  <label for="email">Email *</label><input id="email" name="email" type="email" required />
  <label for="phone">Phone *</label><input id="phone" name="phone" type="tel" required />
  <label for="resume">Resume/CV *</label><input id="resume" name="resume" type="file" required />
  <button type="submit">Submit application</button>
</form></body></html>`;

describe("submitApplicationForm: error after the click", () => {
  let server: http.Server;
  let url: string;
  let tmpDir: string;
  let resumePath: string;
  let profileJson: string;

  beforeAll(async () => {
    tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "founderos-post-click-"));
    resumePath = path.join(tmpDir, "cv.pdf");
    await fs.writeFile(resumePath, Buffer.from("%PDF-1.4 dummy cv payload"));
    process.env["APPLY_PROFILE_PATH"] = path.join(tmpDir, "apply-profile.json");
    profileJson = JSON.stringify({
      first_name: "Test",
      last_name: "Person",
      email: "test@example.com",
      phone: "+31 6 12345678",
      default_resume: resumePath,
      answers: { work_authorization: "requires-sponsorship", auto_consent: true },
    });
    await fs.writeFile(process.env["APPLY_PROFILE_PATH"], profileJson);
    server = http.createServer((_req, res) => {
      res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
      res.end(FORM_HTML);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/apply`;
  });

  afterAll(async () => {
    await new Promise<void>((r) => server.close(() => r()));
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  it.skipIf(!canLaunchBrowser)("returns clicked:true, confirmed:false (not ok:false) when the post-click step throws", async () => {
    const parsed = parseApplyProfile(profileJson);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;
    const res = await submitApplicationForm(url, "Acme AI", parsed.profile, { resumePath });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.clicked).toBe(true);
    expect(res.confirmed).toBe(false);
    expect(res.evidence).toMatch(/check your email/i);
  }, 120_000);
});
