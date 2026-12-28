/**
 * FounderOS - where the funded-startups messages go, and who may ask for them (T-139)
 * ==================================================================================
 * The cron, the research and the Monday line post in the jobs group (JOBHUNT_CHAT_ID; the founder's chat when it is
 * unset or unreachable). /funded and the `fr:` buttons work for the founder there and in his own chat, nowhere else.
 */

import type { Context } from "grammy";
import { env } from "../core/config.js";
import { isFounderDm } from "../gateway/decision-loop.js";
import { jobsChatId, sendMessageTo, sendToJobsChat } from "../infra/telegram-send.js";
import type { Button } from "../tools/jobhunt/funded-research-format.js";

export type FundedChat = "jobs" | "founder";
export type FundedSend = (html: string, keyboard?: Button[][]) => Promise<void>;

/** The chat to answer in, or null when this sender or this chat may not use the funded digest. */
export function fundedChatOf(ctx: Context, ownerUserId: string | null): FundedChat | null {
  if (isFounderDm(ctx, ownerUserId)) return "founder";
  const isFounder = ownerUserId !== null && String(ctx.from?.id) === ownerUserId;
  return isFounder && ctx.chat !== undefined && String(ctx.chat.id) === jobsChatId() ? "jobs" : null;
}

/** Link previews off: eight article links would otherwise unfurl one card. */
export function fundedSendTo(chat: FundedChat): FundedSend {
  if (chat === "jobs") return (html, keyboard) => sendToJobsChat(html, "HTML", keyboard, { linkPreview: false });
  return async (html, keyboard) => {
    await sendMessageTo(env.TELEGRAM_CHAT_ID, html, { parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...(keyboard?.length ? { reply_markup: { inline_keyboard: keyboard } } : {}) });
  };
}
