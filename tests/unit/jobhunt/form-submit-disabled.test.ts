/** T-57: a visible Submit that is disabled is diagnosed and refused, never clicked into a 10 s timeout. */
import { chromium, type Browser } from "playwright";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { describeDisabledSubmit, diagnoseDisabledSubmit } from "../../../src/tools/jobhunt/form-submit-diagnose.js";

let browser: Browser;
beforeAll(async () => { browser = await chromium.launch(process.env["PW_CHROME"] ? { executablePath: process.env["PW_CHROME"] } : {}); }, 60_000);
afterAll(async () => { await browser?.close(); });

const page = (disabled: boolean) => `<form>
  <label>Email <input id="e" type="email" required value="a@b.c"></label>
  <label>Phone <input id="p" type="text" required></label>
  <label><input type="checkbox" id="c"> I agree to the privacy policy</label>
  <button type="submit" id="s" ${disabled ? "disabled" : ""}>Submit</button></form>`;

describe("describeDisabledSubmit", () => {
  it("names the open box and field", () => {
    const r = describeDisabledSubmit({ uncheckedBoxes: ["privacy"], emptyRequired: ["Phone"] });
    expect(r).toContain("disabled");
    expect(r).toContain("privacy");
    expect(r).toContain("Phone");
  });
  it("still refuses with a generic reason when nothing is found", () => {
    expect(describeDisabledSubmit({ uncheckedBoxes: [], emptyRequired: [] })).toContain("no unchecked box");
  });
});

describe("diagnoseDisabledSubmit (real DOM)", () => {
  it("returns a reason naming the consent box and empty field for a disabled button, without clicking or ticking", async () => {
    const p = await browser.newPage();
    await p.setContent(page(true));
    const reason = await diagnoseDisabledSubmit(p, p.locator("#s"));
    expect(reason).toContain("privacy policy");
    expect(reason).toContain("Phone");
    expect(await p.locator("#c").isChecked()).toBe(false);
    await p.close();
  });
  it("returns null for an enabled button", async () => {
    const p = await browser.newPage();
    await p.setContent(page(false));
    expect(await diagnoseDisabledSubmit(p, p.locator("#s"))).toBeNull();
    await p.close();
  });
});
