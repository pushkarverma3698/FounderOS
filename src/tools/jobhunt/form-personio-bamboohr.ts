/**
 * FounderOS — Personio and BambooHR apply flows (T-92; live pages checked 2026-12-11).
 * Personio: the posting (/job/<id>) holds no inputs; the form is a separate page at /job/<id>/apply.
 * BambooHR: the posting (/careers/<id>) renders the form inline only after the "Apply for This Job" button is pressed.
 * Neither step clicks Submit; bot checks are reported by the lane, not bypassed.
 */
import type { Page } from "playwright";

const PERSONIO_POSTING = /^(\/job\/\d+)\/?$/;
const BAMBOO_APPLY_BUTTON = /^apply for this job$/i;

/** The Personio apply-form URL for a posting URL; other URLs (already /apply, not Personio) come back unchanged. Pure. */
export function personioApplyUrl(url: string): string {
  try {
    const u = new URL(url);
    if (!/(^|\.)personio\.(com|de)$/i.test(u.hostname)) return url;
    const m = PERSONIO_POSTING.exec(u.pathname);
    if (!m) return url;
    u.pathname = `${m[1]}/apply`;
    return u.toString();
  } catch {
    return url; // not a URL; leave it for the caller's own check
  }
}

/** Press BambooHR's "Apply for This Job" so the inline application form renders. */
export async function revealBambooHrForm(page: Page): Promise<void> {
  // allow-failopen: networkidle is best-effort; the button check decides what happens.
  await page.waitForLoadState("networkidle", { timeout: 8_000 }).catch(() => undefined);
  const button = page.getByRole("button", { name: BAMBOO_APPLY_BUTTON });
  // allow-failopen: an unreadable count means no button; scrapePageFields reports what is there.
  if ((await button.count().catch(() => 0)) === 0) return;
  // allow-failopen: a failed click leaves the posting as it is; the no-fields reason reports it.
  const clicked = await button.first().click({ timeout: 5_000 }).then(() => true).catch(() => false);
  if (!clicked) return;
  await page
    .locator('input[name="firstName"], input[name="email"]')
    .first()
    .waitFor({ state: "visible", timeout: 8_000 })
    // allow-failopen: scrapePageFields runs next regardless.
    .catch(() => undefined);
}
