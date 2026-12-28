/**
 * FounderOS - the Research and sent/skipped/replied buttons (T-135)
 * =================================================================
 * Handles `fr:` callbacks from the funded-startups digest and from a research message. Founder-only, in his own chat
 * or the jobs group, checked before anything else happens. A Research tap answers the callback at once, researches (one run per
 * row: a double tap gets "already running"), and replies in the same chat with one message.
 */

import type { Context } from "grammy";
import { childLogger } from "../infra/logger.js";
import { realResearchStore, type OutreachStatus } from "../db/funded-research-queries.js";
import { FUNDED_CALLBACK_PREFIX, outreachKeyboard, parseFundedCallback, renderBrief } from "../tools/jobhunt/funded-research-format.js";
import { realFundedStore } from "../db/funded-startups-queries.js";
import { exportBoard } from "./funded-board.js";
import { fundedChatOf } from "./funded-chat.js";
import { realResearchDeps, researchRow, type ResearchRunDeps } from "./funded-research-run.js";

const log = childLogger({ module: "funded-callbacks" });

export interface FundedCallbackDeps {
  readonly research: () => ResearchRunDeps;
  readonly setOutreach: (id: string, status: OutreachStatus, at: Date) => Promise<boolean>;
  /** T-143: refresh the UI board file after a tap changed a row. Never throws. */
  readonly refreshBoard?: () => Promise<unknown>;
}

export async function realFundedCallbackDeps(): Promise<FundedCallbackDeps> {
  const { workerModel } = await import("./funded-digest.js");
  const store = realResearchStore();
  const funded = realFundedStore();
  return { research: () => realResearchDeps(workerModel), setOutreach: (id, status, at) => store.setOutreach(id, status, at), refreshBoard: () => exportBoard((since) => funded.rowsSince(since), new Date()) };
}

/** False when the payload is not ours, so the next handler gets it. */
export async function handleFundedCallback(ctx: Context, ownerUserId: string | null, deps?: FundedCallbackDeps): Promise<boolean> {
  const data = ctx.callbackQuery?.data ?? "";
  if (!data.startsWith(FUNDED_CALLBACK_PREFIX)) return false;
  if (fundedChatOf(ctx, ownerUserId) === null) {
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
      if (found) await d.refreshBoard?.(); // after the toast: the tap never waits on the file
      return true;
    }
    await ctx.answerCallbackQuery({ text: "Researching, about a minute." });
    // Detached: the bot handles updates one at a time, so a minute of research here would freeze every other button. The
    // brief arrives as its own message; a failure is logged and reported to him, never left as an unhandled rejection.
    void researchAndReply(ctx, tap.id, d).catch((err: unknown) => log.error({ err: String(err).slice(0, 200) }, "Funded research reply failed"));
  } catch (err) {
    log.error({ err: String(err).slice(0, 200) }, "Funded callback failed");
    await ctx.answerCallbackQuery({ text: "Something went wrong. Try again." }).catch(() => undefined); // allow-failopen: the toast is a courtesy
  }
  return true;
}

/** Runs the research and replies in the chat of the tap. Never rejects: every failure is logged and answered with one line. */
async function researchAndReply(ctx: Context, id: string, d: FundedCallbackDeps): Promise<void> {
  try {
    const out = await researchRow(id, d.research(), "tap");
    if (out.status === "done") await d.refreshBoard?.();
    if (out.status === "done" || out.status === "cached") {
      await ctx.reply(renderBrief(out.brief), { parse_mode: "HTML", link_preview_options: { is_disabled: true }, reply_markup: { inline_keyboard: outreachKeyboard(id) } });
    } else {
      await ctx.reply(out.status === "busy" ? "Already researching this one. The result comes in one message." : out.status === "missing" ? "That startup is no longer stored." : "Research failed for this one. Tap Research again to retry.");
    }
  } catch (err) {
    log.error({ err: String(err).slice(0, 200), id }, "Funded research reply failed");
    await ctx.reply("Research failed for this one. Tap Research again to retry.").catch((e: unknown) => log.error({ err: String(e).slice(0, 200) }, "Failure notice could not be sent")); // allow-failopen: nothing more can be done if Telegram refuses
  }
}
