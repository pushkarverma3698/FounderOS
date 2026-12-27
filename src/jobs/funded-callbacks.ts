/**
 * FounderOS - the Research and sent/skipped/replied buttons (T-135)
 * =================================================================
 * Handles `fr:` callbacks from the funded-startups digest and from a research message. Founder-only: his own private
 * chat, checked before anything else happens. A Research tap answers the callback at once, researches (one run per
 * row: a double tap gets "already running"), and replies in his chat with one message.
 */

import type { Context } from "grammy";
import { isFounderDm } from "../gateway/decision-loop.js";
import { childLogger } from "../infra/logger.js";
import { realResearchStore, type OutreachStatus } from "../db/funded-research-queries.js";
import { FUNDED_CALLBACK_PREFIX, outreachKeyboard, parseFundedCallback, renderBrief } from "../tools/jobhunt/funded-research-format.js";
import { realResearchDeps, researchRow, type ResearchRunDeps } from "./funded-research-run.js";

const log = childLogger({ module: "funded-callbacks" });

export interface FundedCallbackDeps {
  readonly research: () => ResearchRunDeps;
  readonly setOutreach: (id: string, status: OutreachStatus, at: Date) => Promise<boolean>;
}

export async function realFundedCallbackDeps(): Promise<FundedCallbackDeps> {
  const { workerModel } = await import("./funded-digest.js");
  const store = realResearchStore();
  return { research: () => realResearchDeps(workerModel), setOutreach: (id, status, at) => store.setOutreach(id, status, at) };
}

/** False when the payload is not ours, so the next handler gets it. */
export async function handleFundedCallback(ctx: Context, ownerUserId: string | null, deps?: FundedCallbackDeps): Promise<boolean> {
  const data = ctx.callbackQuery?.data ?? "";
  if (!data.startsWith(FUNDED_CALLBACK_PREFIX)) return false;
  if (!isFounderDm(ctx, ownerUserId)) {
    await ctx.answerCallbackQuery({ text: "Only the founder can use this." });
    return true;
  }
  const tap = parseFundedCallback(data);
  if (!tap) {
    await ctx.answerCallbackQuery({ text: "That button is out of date." });
    return true;
  }
  try {
    const d = deps ?? (await realFundedCallbackDeps());
    if (tap.action !== "research") {
      const found = await d.setOutreach(tap.id, tap.action, new Date());
      await ctx.answerCallbackQuery({ text: found ? `Marked ${tap.action}.` : "That row is gone." });
      return true;
    }
    await ctx.answerCallbackQuery({ text: "Researching, about a minute." });
    const out = await researchRow(tap.id, d.research());
    if (out.status === "done" || out.status === "cached") {
      await ctx.reply(renderBrief(out.brief), { parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: outreachKeyboard(tap.id) } });
    } else {
      await ctx.reply(out.status === "busy" ? "Already researching this one. The result comes in one message." : out.status === "missing" ? "That startup is no longer stored." : "Research failed for this one. Tap Research again to retry.");
    }
  } catch (err) {
    log.error({ err: String(err).slice(0, 200) }, "Funded callback failed");
    await ctx.answerCallbackQuery({ text: "Something went wrong. Try again." }).catch(() => undefined); // allow-failopen: the toast is a courtesy
  }
  return true;
}
