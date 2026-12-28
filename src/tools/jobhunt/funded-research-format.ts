/**
 * FounderOS - the research message and its buttons (T-135)
 * ========================================================
 * Pure rendering. Every dynamic string is escaped, every link is checked, and the message is one Telegram message.
 * Callback data is `fr:<r|s|k|p>:<row uuid>` (under Telegram's 64-byte limit): r researches, s/k/p record sent,
 * skipped, replied.
 */

import { FACT_KINDS, type FactKind } from "./funded-facts.js";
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

const claimLine = (label: string, c: Claim, show: (c: Claim) => string): string => `${label}: ${show(c)} (${link("source", c.source)})`;

/** Anything in the brief he can use, from the company site or from the article alone. */
export const hasFacts = (b: Brief): boolean => Boolean(b.website || b.builds || b.need || b.contact || b.roles.length || b.draft || b.facts?.length || b.people?.length);

export const FACT_LABELS: Record<FactKind, string> = {
  customers: "Customers", traction: "Traction", investors: "Investors", use_of_funds: "Money is for", tech: "Tech", team_size: "Team", founded: "Founded", location: "Where",
};
/** How much of a long brief is shown. The steps below shrink it until it is one Telegram message. */
interface Size { readonly roles: number; readonly perKind: number; readonly kinds: number; readonly news: number; readonly keep: number }
const SIZES: readonly Size[] = [
  { roles: 5, perKind: 2, kinds: 8, news: 3, keep: 99 }, { roles: 5, perKind: 1, kinds: 8, news: 2, keep: 99 }, { roles: 3, perKind: 1, kinds: 5, news: 0, keep: 99 },
  { roles: 2, perKind: 1, kinds: 2, news: 0, keep: 99 }, { roles: 0, perKind: 0, kinds: 0, news: 0, keep: 99 }, ...[7, 6, 5, 4, 3].map((keep) => ({ roles: 0, perKind: 0, kinds: 0, news: 0, keep })),
];

function rolesBlock(brief: Brief, max: number): string | null {
  const others = brief.otherRoles ? `${brief.otherRoles} other engineering role${brief.otherRoles === 1 ? "" : "s"} on the site` : "";
  if (!brief.roles.length) return others ? `Open roles that fit: none; ${others}` : null;
  const listed = brief.roles.slice(0, max).map((r) => `\n- ${link(r.title, r.url)}${r.location ? `, ${esc(truncateAtWord(r.location, 40))}` : ""}`).join("");
  return `Open roles that fit:${listed}${brief.roles.length > max ? `\n(${brief.roles.length - max} more on the careers page)` : ""}${others ? `\n(${others})` : ""}`;
}

/** What was found, each line with its source; then one line that names what was not found. */
export function renderBrief(brief: Brief): string {
  const missing = [
    brief.website ? "" : "website", brief.builds ? "" : "what it builds", brief.people?.length ? "" : "founders", brief.roles.length || brief.otherRoles ? "" : "open roles",
    brief.need ? "" : "a likely need", brief.contact ? "" : "the right person's role", brief.draft ? "" : "a draft",
  ].filter(Boolean).join(", ");
  // A refused or timed-out page says so: the site may answer next time, which is different from "not found".
  const gap = !missing ? null
    : brief.unreadable ? `Not found: ${missing}. The page could not be read (the site refused or timed out; a later tap retries).`
      : brief.unnamed ? `Not found: ${missing}. The reason: the linked article does not name this company, and no other source did.` : `Not found: ${missing}.`;
  const build = (z: Size): string => {
    const kinds = FACT_KINDS.flatMap((kind) => { const of = (brief.facts ?? []).filter((f) => f.kind === kind).slice(0, z.perKind); return of.length ? [of.map((f) => `${FACT_LABELS[kind]}: "${esc(f.text)}" (${link("source", f.source)})`).join("\n")] : []; }).slice(0, z.kinds);
    const people = (brief.people ?? []).map((p) => `\n- ${esc(p.name)}, ${esc(p.role)} (${link("source", p.source)}, ${link("find on LinkedIn", p.search)})`).join("");
    const blocks = [
      `<b>${esc(brief.company)}</b>, researched${brief.country ? ` (${esc(brief.country)})` : ""}`,
      brief.website && claimLine("Website", brief.website, (c) => `${esc(c.text)}${c.guessed ? " (found by name, check it)" : ""}`),
      brief.builds && claimLine("Builds", brief.builds, (c) => `"${esc(c.text)}"`),
      rolesBlock(brief, z.roles),
      brief.need && claimLine("Likely need", brief.need, (c) => `"${esc(c.text)}"`),
      brief.contact && claimLine("Right person's role", brief.contact, (c) => esc(c.text)),
      z.kinds > 0 && people ? `People:${people}` : null,
      kinds.length ? kinds.join("\n") : null,
      z.news > 0 && brief.news?.length ? `Also read: ${brief.news.slice(0, z.news).map((n) => link(truncateAtWord(n.title, 70), n.url)).join("; ")}` : null,
      gap,
      brief.draft && `Draft (${brief.kind === "job" ? "job" : "client work"}):\n<blockquote>${esc(brief.draft)}</blockquote>`,
      "Nothing was sent. Tap what you did with it.",
    ].filter((b): b is string => Boolean(b));
    return blocks.slice(0, z.keep).join("\n\n");
  };
  // Blocks are whole HTML units split on blank lines, so dropping trailing ones never cuts a tag.
  const sizes = SIZES.map(build);
  return sizes.find((text) => text.length <= TELEGRAM_MAX_CHARS - 100) ?? sizes.at(-1)!;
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
