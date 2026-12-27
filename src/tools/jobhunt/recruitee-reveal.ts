/**
 * Recruitee on the employer's own domain (T-96): where the application form lives
 * ===============================================================================
 * Pure. A posting at `/o/<slug>` hides its form in one of two layouts, and the scraper read neither as a form:
 *   A. `form#offer-application-form` is in the page but hidden behind a tab (tsg.careers, 2026-10-20).
 *   B. No form at all: an `<a href="/o/<slug>/c/new">` wraps the Apply button (jobs.cm.com, 2026-12; Stibbe and CCS
 *      rows of 2026-12-03/08 read "0 of 1 fields" and "no fillable form fields").
 * Both open on `/o/<slug>/c/new`. This returns that URL, or null when the page is not such a posting.
 */

const OFFER_PATH = /^\/o\/[^/]+\/?$/;
const NEW_CANDIDATE_HREF = /^\/o\/[^/?#]+\/c\/new\/?$/;

export interface RecruiteeRevealInput {
  readonly pageUrl: string;
  /** href attributes of every anchor on the page, as written. */
  readonly hrefs: readonly string[];
  /** form#offer-application-form exists and is not visible. */
  readonly hiddenOfferForm: boolean;
}

export function recruiteeNewCandidateUrl(input: RecruiteeRevealInput): string | null {
  const here = new URL(input.pageUrl);
  if (!OFFER_PATH.test(here.pathname)) return null;
  const base = here.pathname.replace(/\/$/, "");
  const linked = input.hrefs.some((href) => {
    try {
      const u = new URL(href, here);
      return u.origin === here.origin && NEW_CANDIDATE_HREF.test(u.pathname) && u.pathname.startsWith(`${base}/`);
    } catch {
      return false;
    }
  });
  if (!input.hiddenOfferForm && !linked) return null;
  const target = new URL(here.toString());
  target.pathname = `${base}/c/new`;
  return target.toString();
}
