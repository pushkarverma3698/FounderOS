/**
 * FounderOS: /startup <company>, look one funded startup up by name (T-142)
 * =========================================================================
 * Founder only, in his own chat or the jobs group (funded-chat.ts). A stored company with a dossier answers with it and
 * the sent/skipped/replied buttons; one without a dossier answers with what is known and a Research button (the `fr:r:`
 * tap runs the research). A company that is not stored is stored now with verdict skip, so it never enters the LinkedIn
 * export by itself. Nothing is sent to the company.
 */

import type { Context } from "grammy";
import { LOOKUP_SOURCE, realBrowseStore, type BrowseStore } from "../db/funded-browse-queries.js";
import type { FundedStartupRow } from "../db/funded-startups-schema.js";
import { childLogger } from "../infra/logger.js";
import type { Brief } from "../tools/jobhunt/funded-research.js";
import { outreachKeyboard, renderBrief, type Button } from "../tools/jobhunt/funded-research-format.js";
import { esc, link } from "../tools/jobhunt/telegram-format.js";
import { fundedChatOf } from "./funded-chat.js";

const log = childLogger({ module: "startup-command" });
const MAX_NAME = 120;

const facts = (r: FundedStartupRow): string =>
  [r.round, r.amount_millions === null ? null : `${Number(r.amount_millions)}M ${r.currency ?? ""}`.trim(), r.country, r.announced_at.toISOString().slice(0, 10)].filter(Boolean).join(", ");

/** The reply for one stored row: its dossier, or what is known with a Research button. Pure. */
export function startupReply(r: FundedStartupRow, others: readonly FundedStartupRow[]): { html: string; keyboard: Button[][] } {
  const also = others.length ? `\n\nAlso matches: ${others.map((o) => esc(o.company)).join(", ")}. Send the full name to pick one.` : "";
  if (r.research) return { html: renderBrief(r.research as Brief) + also, keyboard: outreachKeyboard(r.id) };
  if (r.source === LOOKUP_SOURCE) return { html: `<b>${esc(r.company)}</b> is stored as a lookup. It has no funding article, so there is nothing to research.${also}`, keyboard: [] };
  const lines = [`<b>${esc(r.company)}</b>: ${esc(facts(r))}`, r.what_it_does ? esc(r.what_it_does) : "", `No dossier yet. ${link("Funding article", r.article_url)}`].filter(Boolean);
  return { html: lines.join("\n") + also, keyboard: [[{ text: "Research", callback_data: `fr:r:${r.id}` }]] };
}

export async function handleStartup(ctx: Context, ownerUserId: string | null, store: BrowseStore = realBrowseStore(), now: () => Date = () => new Date()): Promise<void> {
  if (fundedChatOf(ctx, ownerUserId) === null) {
    await ctx.reply("Only the founder can use this, in the jobs group or his own chat.");
    return;
  }
  const name = String(ctx.match ?? "").replace(/\s+/g, " ").trim().slice(0, MAX_NAME);
  if (!name) {
    await ctx.reply("Send /startup and a company name, for example /startup Mollie.");
    return;
  }
  try {
    const [first, ...others] = await store.findByName(name);
    if (!first) {
      const row = await store.insertLookup(name, now());
      await ctx.reply(`<b>${esc(row.company)}</b> is not in the funded list. I stored it as a lookup (skipped, never exported). No funding article, so no dossier.`, { parse_mode: "HTML" });
      return;
    }
    const reply = startupReply(first, others);
    await ctx.reply(reply.html, { parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...(reply.keyboard.length ? { reply_markup: { inline_keyboard: reply.keyboard } } : {}) });
  } catch (err) {
    log.error({ err: String(err).slice(0, 200) }, "/startup failed");
    await ctx.reply("Could not look that up. Try again in a minute.");
  }
}
