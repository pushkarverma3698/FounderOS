/**
 * FounderOS - the research message and its buttons (T-135)
 * ========================================================
 * Pure rendering. Every dynamic string is escaped, every link is checked, and the message is one Telegram message.
 * Callback data is `fr:<r|s|k|p>:<row uuid>` (under Telegram's 64-byte limit): r researches, s/k/p record sent,
 * skipped, replied.
 */

import type { Brief, Claim } from "./funded-research.js";
import { TELEGRAM_MAX_CHARS, esc, link, truncateAtWord } from "./telegram-format.js";

export type Button = { readonly text: string; readonly callback_data: string };
export const FUNDED_CALLBACK_PREFIX = "fr:";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const ACTIONS = { r: "research", s: "sent", k: "skipped", p: "replied" } as const;
export type FundedAction = (typeof ACTIONS)[keyof typeof ACTIONS];

/** The action and row id in a callback payload, or null for anything else (parsed at the boundary). */
export function parseFundedCallback(data: string): { action: FundedAction; id: string } | null {
  const [prefix, key, id, extra] = data.split(":");
  if (`${prefix}:` !== FUNDED_CALLBACK_PREFIX || extra !== undefined || !key || !(key in ACTIONS) || !id || !UUID.test(id)) return null;
  return { action: ACTIONS[key as keyof typeof ACTIONS], id: id.toLowerCase() };
}

/** One Research button per digest row, in digest order. */
export function digestKeyboard(rows: readonly { readonly id: string; readonly company: string }[]): Button[][] {
  return rows.map((r, i) => [{ text: `Research ${i + 1}. ${truncateAtWord(r.company, 28)}`, callback_data: `fr:r:${r.id}` }]);
}

/** One tap records what he did with the draft. */
export function outreachKeyboard(id: string): Button[][] {
  return [[{ text: "Sent", callback_data: `fr:s:${id}` }, { text: "Skipped", callback_data: `fr:k:${id}` }, { text: "Replied", callback_data: `fr:p:${id}` }]];
}

const claimLine = (label: string, c: Claim | null, show: (c: Claim) => string, miss: string): string =>
  `${label}: ${c ? `${show(c)} (${link("source", c.source)})` : miss}`;

/** Anything in the brief he can use, from the company site or from the article alone. */
export const hasFacts = (b: Brief): boolean => Boolean(b.website || b.builds || b.need || b.contact || b.roles.length || b.draft);

export function renderBrief(brief: Brief): string {
  // A refused or timed-out page says so: the site may answer next time, which is different from "not found".
  const NOT_FOUND = brief.unreadable
    ? "could not be read (the site refused or timed out; a later tap retries)"
    : brief.unnamed ? "not found (the linked article does not name this company)" : "not found";
  const others = brief.otherRoles ? `${brief.otherRoles} other engineering role${brief.otherRoles === 1 ? "" : "s"} on the site` : "";
  const noRoles = others ? ` none; ${others}` : ` ${NOT_FOUND}`;
  const rolesWith = (n: number): string => (brief.roles.length ? brief.roles.slice(0, n).map((r) => `\n- ${link(r.title, r.url)}`).join("") + (brief.roles.length > n ? `\n(${brief.roles.length - n} more on the careers page)` : "") + (others ? `\n(${others})` : "") : noRoles);
  const build = (roleCount: number, keep: number): string => {
    const blocks = [
      `<b>${esc(brief.company)}</b>, researched`,
      claimLine("Website", brief.website, (c) => esc(c.text), NOT_FOUND),
      claimLine("Builds", brief.builds, (c) => `"${esc(c.text)}"`, NOT_FOUND),
      `Open roles that fit:${rolesWith(roleCount)}`,
      claimLine("Likely need", brief.need, (c) => `"${esc(c.text)}"`, NOT_FOUND),
      claimLine("Right person's role", brief.contact, (c) => esc(c.text), NOT_FOUND),
      brief.draft ? `Draft (${brief.kind === "job" ? "job" : "client work"}):\n<blockquote>${esc(brief.draft)}</blockquote>` : `Draft: ${NOT_FOUND}`,
      "Nothing was sent. Tap what you did with it.",
    ];
    return blocks.slice(0, keep).join("\n\n");
  };
  // Blocks are whole HTML units split on blank lines, so dropping trailing ones never cuts a tag. Roles shrink first.
  const limit = TELEGRAM_MAX_CHARS - 100;
  for (const [n, keep] of [[5, 8], [2, 8], [0, 8], [0, 7], [0, 6], [0, 5], [0, 4]] as const) {
    const text = build(n, keep);
    if (text.length <= limit) return text;
  }
  return build(0, 3);
}

const WEEK_MS = 7 * 24 * 3_600_000;
export interface WeeklyCounts { readonly found: number; readonly researched: number; readonly sent: number; readonly replied: number; readonly skipped: number }

interface WeeklyRow { readonly announced_at: Date; readonly research: unknown; readonly researched_at: Date | null; readonly outreach_status: string | null; readonly outreach_at: Date | null }

/** Each number by its own date: announced, researched or tapped in the last 7 days. A reply implies a send, so replied never exceeds sent. */
export function weeklyCounts(rows: readonly WeeklyRow[], now: Date): WeeklyCounts {
  const recent = (at: Date | null): boolean => at !== null && now.getTime() - at.getTime() <= WEEK_MS;
  const status = (s: string): number => rows.filter((r) => r.outreach_status === s && recent(r.outreach_at)).length;
  return { found: rows.filter((r) => recent(r.announced_at)).length, researched: rows.filter((r) => r.research && recent(r.researched_at)).length, sent: status("sent") + status("replied"), replied: status("replied"), skipped: status("skipped") };
}

/** Sent and replied come only from his taps, so with no tap recorded the message says that instead of printing 0 as a fact. */
export function renderWeekly(c: WeeklyCounts): string {
  const head = `<b>Funded startups, last 7 days</b>\nFound ${c.found}, researched ${c.researched}`;
  if (c.sent === 0 && c.replied === 0) return `${head}.\nSent and replied: no taps recorded. They count only what you tap on a research message${c.skipped ? ` (skipped: ${c.skipped})` : ""}.`;
  return `${head}, sent ${c.sent}, replied ${c.replied}${c.skipped ? `, skipped ${c.skipped}` : ""}.\nSent and replied are your own taps.`;
}
