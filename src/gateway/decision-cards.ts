/**
 * FounderOS — decision cards, the pure half
 * =========================================
 * A question that waits for the founder becomes one Telegram message with buttons. The questions come
 * from the task trackers: a worker under another user writes them to a shared folder (decision-store.ts),
 * this module decides what to send or edit, decision-loop.ts talks to Telegram.
 *
 * A tap is a request, not a result: the card says "Saving" until the worker reports what the tracker did.
 *
 * Pure: no I/O, no clock.
 */

import { esc } from "../tools/jobhunt/telegram-format.js";

/** Callback payload: `dq:<card id>:<button key>`. */
export const DECISION_PREFIX = "dq:";
/** Cards he can have unanswered at once; more is a wall, not a list. */
export const MAX_OPEN_CARDS = 5;
/** "Not now" hides a card this long. */
export const LATER_MS = 24 * 60 * 60 * 1000;
/** A feed older than this is a dead worker: send nothing from it, close nothing because of it. */
export const FEED_STALE_MS = 45 * 60 * 1000;
/** A tap with no result after this long is called out on the card. */
export const SAVING_SLOW_MS = 10 * 60 * 1000;
/** A closed card is forgotten after this, unless its question is still listed. */
export const FORGET_MS = 14 * 24 * 60 * 60 * 1000;
/** New cards go out 07:00–22:59 IST only. */
export const WAKE_HOUR = 7;
export const SLEEP_HOUR = 23;
const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;
/** The button every card has; it never reaches the tracker. */
export const LATER_KEY = "later";
/** "My own answer": the bot asks him to type it (a force-reply prompt); the typed text is the answer. */
export const OWN_KEY = "own";
/** The digest's button (claude-notify sends it): show every waiting card again. */
export const SHOW_CARDS = "dq:show";
/** Bumped when every card's buttons change: open cards sent with an older keyboard are sent again (T-177, 2026-12-16). */
export const KEYBOARD_VERSION = 2;
/** A typed answer that looks like a key or password (same rule as decision-bridge's SECRET): never written anywhere. */
const SECRET_RE = /(?<!\S)(?=\S*\d)(?=\S*[A-Za-z])[\w:./+=-]{24,}(?!\S)/;
export const MAX_NOTE_CHARS = 500;

export interface DecisionButton {
  readonly key: string;
  readonly label: string;
}

export interface DecisionCard {
  readonly id: string;
  readonly project: string;
  /** The project in his words ("Job hunt"). */
  readonly label: string;
  readonly question: string;
  /** What happens with no answer, a full sentence. */
  readonly ifNothing: string;
  readonly buttons: readonly DecisionButton[];
  /** An outage only he can end, or a release: sent past MAX_OPEN_CARDS and takes no place in it (T-179). */
  readonly urgent?: boolean;
}

export interface TapResult {
  readonly ok: boolean;
  /** A full sentence for him. */
  readonly text: string;
}

export interface DecisionFeed {
  /** Epoch ms. */
  readonly generatedAt: number;
  /** Projects read without an error: only their cards may be closed for being absent. */
  readonly readProjects: readonly string[];
  readonly cards: readonly DecisionCard[];
  readonly results: Readonly<Record<string, TapResult>>;
}

export type CardStatus = "open" | "saving" | "later" | "closed";

export interface SentCard {
  readonly mid: number;
  readonly card: DecisionCard;
  readonly status: CardStatus;
  /** When the status last changed, epoch ms. */
  readonly at: number;
  /** When he was first asked, epoch ms; never changes, so telegram-log can say how long he took. */
  readonly sentAt?: number;
  readonly tapId?: string;
  readonly answer?: string;
  readonly warned?: boolean;
  /** The keyboard version it was sent with; absent = 1. */
  readonly kb?: number;
  /** The "type your answer" prompt sent for it: a reply to that prompt answers this card. */
  readonly askMid?: number;
}

export type CardState = Readonly<Record<string, SentCard>>;

export type CardAction =
  | { readonly kind: "send"; readonly card: DecisionCard }
  | { readonly kind: "edit"; readonly id: string; readonly text: string; readonly withButtons: boolean; readonly next: SentCard }
  | { readonly kind: "forget"; readonly id: string }
  | { readonly kind: "resend"; readonly id: string; readonly card: DecisionCard; readonly oldMid: number };

export function isAwake(now: number): boolean {
  const hour = new Date(now + IST_OFFSET_MS).getUTCHours();
  return hour >= WAKE_HOUR && hour < SLEEP_HOUR;
}

export function cardText(card: DecisionCard): string {
  return `<b>${esc(card.label)}</b>\n${esc(card.question)}\n\n<i>${esc(card.ifNothing)}</i>`;
}

/** The question with its outcome in place of the buttons. */
export function outcomeText(card: DecisionCard, outcome: string): string {
  return `<b>${esc(card.label)}</b>\n${esc(card.question)}\n\n${esc(outcome)}`;
}

export function cardKeyboard(card: DecisionCard): { text: string; callback_data: string }[][] {
  return [...card.buttons, { key: OWN_KEY, label: "My own answer" }, { key: LATER_KEY, label: "Not now" }].map((b) => [{ text: b.label, callback_data: `${DECISION_PREFIX}${card.id}:${b.key}` }]);
}

export function looksLikeSecret(text: string): boolean {
  return SECRET_RE.test(text);
}

/** The prompt sent when he taps "My own answer". */
export function ownAnswerPrompt(card: DecisionCard): string {
  return `${card.label}: type your answer, then send it.\n${card.question}`;
}

export function parseDecisionCallback(data: string): { id: string; key: string } | null {
  const m = /^dq:([0-9a-f]{10}):([a-z0-9]{1,8})$/.exec(data);
  return m ? { id: m[1]!, key: m[2]! } : null;
}

/** Everything to do now, given the worker's feed and what was sent before. */
export function planCards(feed: DecisionFeed, state: CardState, now: number): CardAction[] {
  const actions: CardAction[] = [];
  const fresh = now - feed.generatedAt <= FEED_STALE_MS;
  const listed = new Map(feed.cards.map((c) => [c.id, c]));
  let open = 0;

  for (const [id, sent] of Object.entries(state)) {
    const result = sent.status === "saving" && sent.tapId ? feed.results[sent.tapId] : undefined;
    const gone = fresh && !listed.has(id) && feed.readProjects.includes(sent.card.project);
    if (sent.status === "saving" && result) {
      if (result.ok || gone) {
        actions.push({ kind: "edit", id, text: outcomeText(sent.card, result.text), withButtons: false, next: { ...sent, status: "closed", at: now } });
      } else {
        open += 1;
        const { tapId: _tap, answer: _answer, warned: _warned, ...rest } = sent;
        actions.push({ kind: "edit", id, text: `${cardText(sent.card)}\n\n${esc(result.text)}`, withButtons: true, next: { ...rest, status: "open", at: now } });
      }
    } else if (sent.status === "saving") {
      open += 1;
      if (!sent.warned && now - sent.at > SAVING_SLOW_MS) {
        const text = outcomeText(sent.card, `Your answer "${sent.answer ?? ""}" is kept but not applied yet: the helper on the server has not picked it up.`);
        actions.push({ kind: "edit", id, text, withButtons: false, next: { ...sent, warned: true } });
      }
    } else if (gone && (sent.status === "open" || sent.status === "later")) {
      actions.push({ kind: "edit", id, text: outcomeText(sent.card, "Closed: this was settled somewhere else."), withButtons: false, next: { ...sent, status: "closed", at: now } });
    } else if (sent.status === "open") {
      if (!sent.card.urgent) open += 1;
      const current = listed.get(id);
      if ((sent.kb ?? 1) < KEYBOARD_VERSION && current && fresh && isAwake(now)) actions.push({ kind: "resend", id, card: current, oldMid: sent.mid });
    } else if (sent.status === "closed" && gone && now - sent.at > FORGET_MS) {
      actions.push({ kind: "forget", id });
    }
  }

  if (!fresh || !isAwake(now)) return actions;
  for (const card of feed.cards) {
    if (!card.urgent && open >= MAX_OPEN_CARDS) continue;
    const sent = state[card.id];
    const due = !sent || (sent.status === "later" && now - sent.at >= LATER_MS);
    if (!due) continue;
    if (!card.urgent) open += 1;
    actions.push({ kind: "send", card });
  }
  return actions;
}

/** The card a tap or reply leaves behind, or null when it cannot be answered any more. */
export function answerCard(sent: SentCard | undefined, tapId: string, answer: string, now: number): SentCard | null {
  if (!sent || (sent.status !== "open" && sent.status !== "later")) return null;
  const { warned: _warned, ...rest } = sent;
  return { ...rest, status: "saving", at: now, tapId, answer };
}
