/**
 * FounderOS — decision cards, the Telegram half
 * =============================================
 * Every LOOP_MS: read the worker's feed, send and edit cards. On a tap or a reply to a card: write the
 * tap down, then edit the card. Only the founder, only in his own chat with the bot.
 */

import type { Api, Context } from "grammy";
import { childLogger } from "../infra/logger.js";
import { screenQuiet } from "../infra/screen-log.js";
import {
  answerCard,
  cardKeyboard,
  cardText,
  DECISION_PREFIX,
  KEYBOARD_VERSION,
  LATER_KEY,
  looksLikeSecret,
  OWN_KEY,
  ownAnswerPrompt,
  MAX_NOTE_CHARS,
  outcomeText,
  parseDecisionCallback,
  planCards,
  SHOW_CARDS,
  type CardState,
  type DecisionCard,
  type SentCard,
} from "./decision-cards.js";
import { appendTap, decisionDir, newTapId, readCards, readFeed, writeCards } from "./decision-store.js";

const log = childLogger({ module: "gateway:decision-cards" });

/** How often the feed is read. */
export const LOOP_MS = 20_000;

/** One change to cards.json at a time: the loop and a tap both read, talk to Telegram and write. */
let queue: Promise<unknown> = Promise.resolve();
function exclusive<T>(fn: () => Promise<T>): Promise<T> {
  const run = queue.then(fn, fn);
  // allow-failopen: the caller of `run` gets the error; this only keeps the queue usable.
  queue = run.catch(() => undefined);
  return run;
}

async function edit(api: Api, chatId: string, sent: SentCard, text: string, withButtons: boolean): Promise<void> {
  await screenQuiet(() =>
    api.editMessageText(chatId, sent.mid, text, {
      parse_mode: "HTML",
      reply_markup: { inline_keyboard: withButtons ? cardKeyboard(sent.card) : [] },
    }),
  ).catch((err: unknown) => {
    // allow-failopen: the state is on disk and says what is true; a deleted or unchanged message must not stop the other cards.
    log.warn({ card: sent.card.id, err: String(err) }, "Decision card could not be edited");
  });
}

async function removeMessage(api: Api, chatId: string, mid: number): Promise<void> {
  try {
    await screenQuiet(() => api.deleteMessage(chatId, mid));
  } catch (err) {
    // allow-failopen: Telegram refuses deletes after 48 h; the old copy then stays, its buttons still answer the same card.
    log.warn({ mid, err: String(err) }, "Old decision card could not be deleted");
  }
}

/** A fresh copy of a card at the bottom of the chat; the old one is removed. */
async function moveDown(api: Api, chatId: string, dir: string, state: CardState, id: string, card: DecisionCard, now: number): Promise<CardState> {
  const msg = await screenQuiet(() =>
    api.sendMessage(chatId, cardText(card), { parse_mode: "HTML", reply_markup: { inline_keyboard: cardKeyboard(card) } }),
  );
  const { askMid: _ask, ...prev } = state[id]!;
  const next: CardState = { ...state, [id]: { ...prev, status: "open", mid: msg.message_id, card, kb: KEYBOARD_VERSION, at: now } };
  writeCards(dir, next);
  await removeMessage(api, chatId, prev.mid);
  return next;
}

/** The digest's "Show my cards" button (T-180): every card that waits for him, oldest ask first. */
function showCards(api: Api, chatId: string, dir: string, now: number): Promise<string> {
  return exclusive(async () => {
    let state: CardState = readCards(dir);
    const waiting = Object.entries(state)
      .filter(([, s]) => s.status === "open" || s.status === "later")
      .sort(([, a], [, b]) => (a.sentAt ?? a.at) - (b.sentAt ?? b.at));
    for (const [id, s] of waiting) state = await moveDown(api, chatId, dir, state, id, s.card, now);
    return waiting.length ? "Your cards are below." : "Nothing waits for you.";
  });
}

/** One pass over the feed. */
export function syncCards(api: Api, ownerChatId: string, now: number = Date.now()): Promise<void> {
  return exclusive(async () => {
    const dir = decisionDir();
    const feed = dir ? readFeed(dir) : null;
    if (!dir || !feed) return;
    let state: CardState = readCards(dir);
    for (const a of planCards(feed, state, now)) {
      if (a.kind === "forget") {
        state = Object.fromEntries(Object.entries(state).filter(([id]) => id !== a.id));
        writeCards(dir, state);
      } else if (a.kind === "edit") {
        // Written first: if the process dies here the card shows an old text, but nothing is done twice.
        state = { ...state, [a.id]: a.next };
        writeCards(dir, state);
        await edit(api, ownerChatId, a.next, a.text, a.withButtons);
      } else if (a.kind === "resend") {
        // T-177: new buttons on an open card: a fresh copy at the bottom of the chat, the old one removed
        state = await moveDown(api, ownerChatId, dir, state, a.id, a.card, now);
      } else {
        const msg = await screenQuiet(() =>
          api.sendMessage(ownerChatId, cardText(a.card), { parse_mode: "HTML", reply_markup: { inline_keyboard: cardKeyboard(a.card) } }),
        );
        state = { ...state, [a.card.id]: { mid: msg.message_id, card: a.card, status: "open", at: now, sentAt: state[a.card.id]?.sentAt ?? now, kb: KEYBOARD_VERSION } };
        writeCards(dir, state);
      }
    }
  });
}

export function isFounderDm(ctx: Context, ownerUserId: string | null): boolean {
  return ownerUserId !== null && ctx.chat?.type === "private" && String(ctx.from?.id) === ownerUserId && String(ctx.chat.id) === ownerUserId;
}

/** Write the answer down, then show "Saving". False when the card can no longer be answered. */
async function take(ctx: Context, dir: string, id: string, key: string | null, answer: string, now: number): Promise<boolean> {
  const state = readCards(dir);
  const tapId = newTapId();
  const next = answerCard(state[id], tapId, answer, now);
  if (!next) return false;
  appendTap(dir, { tapId, cardId: id, key, note: key === null ? answer : null, ts: new Date(now).toISOString() });
  writeCards(dir, { ...state, [id]: next });
  await edit(ctx.api, String(ctx.chat?.id), next, outcomeText(next.card, `Saving: ${answer}`), false);
  return true;
}

/** False when the payload is not ours, so the next callback handler gets it. */
export async function handleDecisionCallback(ctx: Context, ownerUserId: string | null, now: number = Date.now()): Promise<boolean> {
  const data = ctx.callbackQuery?.data ?? "";
  if (!data.startsWith(DECISION_PREFIX)) return false;
  const dir = decisionDir();
  if (!isFounderDm(ctx, ownerUserId)) {
    await ctx.answerCallbackQuery({ text: "Only the founder can answer this." });
    return true;
  }
  if (data === SHOW_CARDS && dir) {
    const toast = await showCards(ctx.api, String(ctx.chat?.id), dir, now).catch((err: unknown) => {
      log.error({ err: String(err) }, "Cards could not be shown again");
      return "Could not show them all. Tap again in a minute.";
    });
    await ctx.answerCallbackQuery({ text: toast });
    return true;
  }
  const tap = parseDecisionCallback(data);
  if (!tap || !dir) {
    await ctx.answerCallbackQuery({ text: "That button is out of date." });
    return true;
  }
  try {
    const toast = await exclusive(async () => {
      const state = readCards(dir);
      const sent = state[tap.id];
      // The buttons of an older copy of this card (shown again after "Not now") still answer the same question.
      if (!sent || (sent.status !== "open" && sent.status !== "later")) return "Already answered.";
      if (tap.key === LATER_KEY) {
        const next: SentCard = { ...sent, status: "later", at: now };
        writeCards(dir, { ...state, [tap.id]: next });
        await edit(ctx.api, String(ctx.chat?.id), next, outcomeText(sent.card, "Not now. I will ask again tomorrow."), false);
        return "I will ask again tomorrow.";
      }
      if (tap.key === OWN_KEY) {
        const chatId = String(ctx.chat?.id);
        const msg = await screenQuiet(() =>
          ctx.api.sendMessage(chatId, ownAnswerPrompt(sent.card), { reply_markup: { force_reply: true, input_field_placeholder: "Your answer" } }),
        );
        writeCards(dir, { ...state, [tap.id]: { ...sent, askMid: msg.message_id } });
        return "Type your answer below.";
      }
      const button = sent.card.buttons.find((b) => b.key === tap.key);
      if (!button) return "That button is out of date.";
      return (await take(ctx, dir, tap.id, button.key, button.label, now)) ? "Saving." : "Already answered.";
    });
    await ctx.answerCallbackQuery({ text: toast });
  } catch (err) {
    log.error({ card: tap.id, err: String(err) }, "Decision tap could not be saved");
    await ctx.answerCallbackQuery({ text: "Could not save that. Tap again in a minute." });
  }
  return true;
}

/** A typed answer: his reply to a card. False when the text is not a reply to one. */
export async function handleDecisionReply(ctx: Context, text: string, ownerUserId: string | null, now: number = Date.now()): Promise<boolean> {
  const mid = ctx.message?.reply_to_message?.message_id;
  const dir = decisionDir();
  if (mid === undefined || !dir || !isFounderDm(ctx, ownerUserId)) return false;
  const answer = text.trim();
  if (answer.startsWith("/")) return false;
  try {
    const reply = await exclusive(async () => {
      const found = Object.entries(readCards(dir)).find(([, s]) => s.mid === mid || s.askMid === mid);
      if (!found) return null;
      if (looksLikeSecret(answer)) {
        // T-177: a key typed here would land in taps.jsonl and the tracker (a git repo). Nothing is written; his message goes.
        await removeMessage(ctx.api, String(ctx.chat?.id), ctx.message!.message_id);
        return "Not saved, and I deleted your message: it looks like a key or password. Put keys on the server instead (ask Claude for the one-line command), then tap Done on the card.";
      }
      if (answer.length > MAX_NOTE_CHARS) return `That answer is too long (${answer.length} characters, at most ${MAX_NOTE_CHARS}). Nothing was saved.`;
      return (await take(ctx, dir, found[0], null, answer, now)) ? "" : "That question is already answered. Nothing was saved.";
    });
    if (reply === null) return false;
    if (reply) await ctx.reply(reply);
  } catch (err) {
    log.error({ err: String(err) }, "Decision reply could not be saved");
    await ctx.reply("Could not save that answer. Send it again in a minute.");
  }
  return true;
}

let timer: NodeJS.Timeout | undefined;

export function startDecisionLoop(api: Api, ownerUserId: string | null): void {
  if (ownerUserId === null) {
    log.warn("No founder user id: decision cards are off");
    return;
  }
  const tick = (): void => {
    syncCards(api, ownerUserId).catch((err: unknown) => {
      // allow-failopen: logged as an error; the next pass tries again, and a bad feed must not stop the jobs bot.
      log.error({ err: String(err) }, "Decision cards pass failed");
    });
  };
  tick();
  timer = setInterval(tick, LOOP_MS);
}

export function stopDecisionLoop(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}
