/**
 * Why is the Submit button present but not clickable? (T-57)
 * ==========================================================
 * Nebius 2026-11-16: `locator.click: Timeout 10000ms exceeded` on a visible `button[type=submit]`. Such a button is
 * disabled until the page is satisfied (a consent box, a hidden required field). We never tick a box or answer a
 * question on the candidate's behalf to unlock it; we name what is open, so the row goes to hand-off with a reason
 * he can act on, instead of waiting out a 10 s click timeout.
 */

import type { Locator, Page } from "playwright";

export interface DisabledSubmitFacts {
  readonly uncheckedBoxes: readonly string[];
  readonly emptyRequired: readonly string[];
}

/** Pure: the one-line reason from what the page showed. */
export function describeDisabledSubmit(facts: DisabledSubmitFacts): string {
  const parts: string[] = [];
  if (facts.uncheckedBoxes.length > 0) parts.push(`unchecked box(es): ${facts.uncheckedBoxes.join("; ")}`);
  if (facts.emptyRequired.length > 0) parts.push(`empty required field(s): ${facts.emptyRequired.join("; ")}`);
  const why = parts.length > 0 ? parts.join("; ") : "no unchecked box or empty required field found";
  return `the Submit button is disabled (${why}); not clicked`;
}

/** Null when the button is enabled; else the reason it is not. Never clicks, ticks or fills anything. */
export async function diagnoseDisabledSubmit(page: Page, button: Locator): Promise<string | null> {
  // allow-failopen: if enabled-ness cannot be read, fall through to the click, which has its own timeout and failure path.
  const disabled = await button.isDisabled({ timeout: 2_000 }).catch(() => false);
  if (!disabled) return null;
  const facts = await page
    .evaluate((): DisabledSubmitFacts => {
      const dom = globalThis as unknown as { document: { querySelectorAll(s: string): ArrayLike<Record<string, unknown> & { closest(s: string): { textContent: string | null } | null; getAttribute(n: string): string | null }> } };
      const name = (el: { closest(s: string): { textContent: string | null } | null; getAttribute(n: string): string | null }): string =>
        ((el.closest("label")?.textContent ?? el.getAttribute("aria-label") ?? el.getAttribute("name") ?? "a field").replace(/\s+/g, " ").trim() || "a field").slice(0, 80);
      const all = Array.from(dom.document.querySelectorAll("input, select, textarea"));
      const uncheckedBoxes = all.filter((e) => e["type"] === "checkbox" && !e["checked"] && (e["required"] || e.getAttribute("aria-required") === "true" || /consent|agree|privacy|terms|akkoord/i.test(name(e)))).map(name);
      const emptyRequired = all.filter((e) => e["type"] !== "checkbox" && e["type"] !== "radio" && e["type"] !== "hidden" && e["required"] && !e["value"]).map(name);
      return { uncheckedBoxes, emptyRequired };
    })
    // allow-failopen: the diagnosis is advisory; the disabled button is still refused with the generic reason.
    .catch((): DisabledSubmitFacts => ({ uncheckedBoxes: [], emptyRequired: [] }));
  return describeDisabledSubmit(facts);
}

/** Evidence line when something threw after the Submit click: the send may have gone out (T-67). */
export function describeCrashAfterClick(message: string): string {
  return `Submit was clicked but the page check failed (${message}); check your email for a confirmation before trying again`;
}
