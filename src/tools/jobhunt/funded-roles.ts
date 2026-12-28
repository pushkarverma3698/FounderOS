/**
 * FounderOS - open roles of a researched company (T-135, T-140)
 * ==============================================================
 * Roles come from the links on the company's own pages and from its job board (Greenhouse, Lever, Ashby and the other
 * boards the job hunt already reads), never from the model. A board counts only when a page of the company points to it.
 */

import { extractBoardToken } from "./board-token.js";
import type { FreeBoard } from "./free-boards.js";
import { checkUrl, type Page } from "./funded-research-fetch.js";
import { norm } from "./funded-text.js";

export interface Role { readonly title: string; readonly url: string; readonly location?: string }
/** The open roles on one job board; empty when it did not answer. */
export type BoardReader = (board: FreeBoard) => Promise<readonly Role[]>;

const ROLE_WORD = /\b(engineer|developer|researcher|scientist|ml|ai|software|data|backend|back-end|full.?stack|front.?end|platform|devops|sre|founding|solutions?)\b/i;
/** A link that is not under a jobs path must say what the role is, so a nav or blog link with "AI" or "data" in it is never a role. */
const STRONG_ROLE = /\b(engineer|developer|researcher|scientist|devops|sre)\b/i;
const JOB_PATH = /\/(jobs?|careers?|positions?|openings?|vacancies|roles?)\/[^/]+/i;
const ATS_NOISE = /\((?:opens? in a new (?:tab|window))\)/gi;
const titleCase = (slug: string): string => slug.split("-").filter(Boolean).map((w) => w[0]!.toUpperCase() + w.slice(1)).join(" ");

/** A short title: the link text when it is short; the start of the text that spells the URL slug; else the slug itself. */
export function roleTitle(rawText: string, href: string): string {
  const text = rawText.replace(ATS_NOISE, " ").replace(/\s+/g, " ").trim();
  const slug = new URL(href).pathname.split("/").filter(Boolean).pop() ?? "";
  const slugWords = slug.split("-").filter(Boolean);
  const lead = text.split(" ").slice(0, slugWords.length);
  if (slugWords.length >= 2 && lead.length === slugWords.length && lead.every((w, i) => norm(w) === norm(slugWords[i]!))) return lead.join(" ");
  const cut = text.split(/\s[–—|]\s/)[0]!.replace(/\s+Remote\b.*$/i, "").trim();
  if (cut.length >= 4 && cut.length <= 60 && ROLE_WORD.test(cut) && !/^remote\b/i.test(cut)) return cut;
  return slugWords.length >= 2 && !/^\d+$/.test(slug) ? titleCase(slug) : cut.slice(0, 60);
}

/** `onCareersPage`: every link there may be a role. On any other page only links that look like a job detail page count. */
export function roleLinks(page: Page, onCareersPage: boolean): Role[] {
  const out: Role[] = [];
  for (const l of page.links) {
    if (!checkUrl(l.href) || (!onCareersPage && !JOB_PATH.test(new URL(l.href).pathname))) continue;
    const title = roleTitle(l.text, l.href);
    const underJobs = JOB_PATH.test(new URL(l.href).pathname);
    if (title.length > 3 && (underJobs ? ROLE_WORD : STRONG_ROLE).test(title)) out.push({ title, url: l.href });
  }
  return out;
}

/** The board a page points to. A home page may show a customer's or an investor's board, so there the token must look like the company's name. */
export function boardOn(page: Page, company: string, onCareersPage: boolean): FreeBoard | null {
  const key = norm(company).replace(/ /g, "");
  for (const url of page.boards ?? []) {
    const account = /^https?:\/\/apply\.workable\.com\/([a-z0-9-]{2,60})\/?(?:[?#]|$)/i.exec(url)?.[1];
    const found = account ? { ats: "workable" as const, token: account } : extractBoardToken(url);
    if (!found || /^(embed|api|www|static|cdn)$/i.test(found.token)) continue;
    const token = norm(found.token.replace(/^eu\//, "")).replace(/ /g, "");
    if (onCareersPage || (token.length >= 4 && (token.startsWith(key) || key.startsWith(token)))) return { name: company, ats: found.ats, token: found.token, markets: [] };
  }
  return null;
}

/** Engineering roles on a board, by title. */
export const engineeringRoles = (roles: readonly Role[]): Role[] => roles.filter((r) => STRONG_ROLE.test(r.title) && checkUrl(r.url) !== null);

/** The real board reader: the same adapters as the job hunt. */
export const readBoard: BoardReader = async (board) => {
  const { fetchBoard } = await import("./free-ats-source.js");
  const got = await fetchBoard(board);
  return got.ok ? got.candidates.map((c) => ({ title: c.title.slice(0, 120), url: c.url, ...(c.location ? { location: c.location.slice(0, 60) } : {}) })) : [];
};
