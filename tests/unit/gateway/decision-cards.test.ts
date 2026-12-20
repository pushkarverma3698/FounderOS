/** T-31: what is sent, edited and closed for a question that waits for the founder. */
import { describe, expect, it } from "vitest";
import {
  answerCard,
  cardKeyboard,
  cardText,
  FEED_STALE_MS,
  FORGET_MS,
  isAwake,
  KEYBOARD_VERSION,
  LATER_MS,
  looksLikeSecret,
  MAX_OPEN_CARDS,
  parseDecisionCallback,
  planCards,
  SAVING_SLOW_MS,
  type CardState,
  type DecisionCard,
  type DecisionFeed,
  type SentCard,
} from "../../../src/gateway/decision-cards.js";

const NOON_IST = Date.parse("2026-12-01T06:30:00Z");
const ID = "0123456789";
const card = (id = ID, project = "founderos-jobs"): DecisionCard => ({
  id,
  project,
  label: "Job hunt",
  question: "May I rename <it>?",
  ifNothing: "If you do nothing, this waits.",
  buttons: [{ key: "yes", label: "Yes" }],
});
const feed = (over: Partial<DecisionFeed> = {}): DecisionFeed => ({ generatedAt: NOON_IST, readProjects: ["founderos-jobs"], cards: [card()], results: {}, ...over });
const sent = (over: Partial<SentCard> = {}): SentCard => ({ mid: 7, card: card(), status: "open", at: NOON_IST, kb: KEYBOARD_VERSION, ...over });
const idOf = (n: number): string => `000000000${n}`;

describe("the card", () => {
  it("shows project, question, what happens with no answer, and escapes HTML", () => {
    const text = cardText(card());
    expect(text).toContain("Job hunt");
    expect(text).toContain("May I rename &lt;it&gt;?");
    expect(text).toContain("If you do nothing, this waits.");
  });

  it("always ends with Not now, and every payload round-trips within Telegram's 64 bytes", () => {
    const rows = cardKeyboard(card()).map((r) => r[0]!);
    expect(rows.map((b) => b.text)).toEqual(["Yes", "My own answer", "Not now"]);
    expect(rows.every((b) => Buffer.byteLength(b.callback_data) <= 64)).toBe(true);
    expect(parseDecisionCallback(rows[0]!.callback_data)).toEqual({ id: ID, key: "yes" });
    expect(parseDecisionCallback("job:1:yes")).toBeNull();
  });
});

describe("planCards", () => {
  it("sends a new card once, not again while it is open", () => {
    expect(planCards(feed(), {}, NOON_IST)).toEqual([{ kind: "send", card: card() }]);
    expect(planCards(feed(), { [ID]: sent() }, NOON_IST)).toEqual([]);
  });

  it("sends nothing at night or from a stale feed", () => {
    const night = Date.parse("2026-12-01T18:00:00Z");
    expect(isAwake(night)).toBe(false);
    expect(planCards(feed({ generatedAt: night }), {}, night)).toEqual([]);
    expect(planCards(feed({ generatedAt: NOON_IST - FEED_STALE_MS - 1 }), {}, NOON_IST)).toEqual([]);
  });

  it("sends an urgent card when the limit is full, wherever it stands, and gives it no place (T-179)", () => {
    const full = Object.fromEntries(Array.from({ length: MAX_OPEN_CARDS }, (_, n) => [idOf(n), sent({ card: card(idOf(n)) })]));
    const listed = Array.from({ length: MAX_OPEN_CARDS + 1 }, (_, n) => card(idOf(n)));
    const urgent = { ...card(idOf(50)), urgent: true };
    expect(planCards(feed({ cards: [...listed, urgent] }), full, NOON_IST)).toEqual([{ kind: "send", card: urgent }]);
    const open = { [idOf(50)]: sent({ card: urgent }) };
    expect(planCards(feed({ cards: [urgent, ...listed] }), open, NOON_IST)).toHaveLength(MAX_OPEN_CARDS);
    const night = NOON_IST + 14 * 3_600_000;
    expect(planCards({ ...feed({ cards: [urgent] }), generatedAt: night }, {}, night)).toEqual([]);
  });

  it("keeps at most MAX_OPEN_CARDS open", () => {
    const cards = Array.from({ length: MAX_OPEN_CARDS + 2 }, (_, n) => card(idOf(n)));
    expect(planCards(feed({ cards }), {}, NOON_IST)).toHaveLength(MAX_OPEN_CARDS);
    expect(planCards(feed({ cards }), { [idOf(0)]: sent({ card: card(idOf(0)) }) }, NOON_IST)).toHaveLength(MAX_OPEN_CARDS - 1);
  });

  it("closes a card whose question is gone, only when its project was read and the feed is fresh", () => {
    const state: CardState = { [ID]: sent() };
    expect(planCards(feed({ cards: [] }), state, NOON_IST)).toEqual([expect.objectContaining({ kind: "edit", withButtons: false, next: expect.objectContaining({ status: "closed" }) })]);
    expect(planCards(feed({ cards: [], readProjects: [] }), state, NOON_IST)).toEqual([]);
    expect(planCards(feed({ cards: [], generatedAt: 0 }), state, NOON_IST)).toEqual([]);
  });

  it("shows the worker's result, and gives the buttons back when nothing was saved", () => {
    const state: CardState = { [ID]: sent({ status: "saving", tapId: "t1", answer: "Yes" }) };
    const ok = planCards(feed({ cards: [], results: { t1: { ok: true, text: "Saved: Yes." } } }), state, NOON_IST);
    expect(ok).toEqual([expect.objectContaining({ kind: "edit", text: expect.stringContaining("Saved: Yes."), withButtons: false, next: expect.objectContaining({ status: "closed" }) })]);
    const bad = planCards(feed({ results: { t1: { ok: false, text: "Nothing was saved." } } }), state, NOON_IST);
    expect(bad).toEqual([expect.objectContaining({ text: expect.stringContaining("Nothing was saved."), withButtons: true, next: expect.objectContaining({ status: "open" }) })]);
    expect(JSON.stringify(bad)).not.toContain("t1");
  });

  it("says once when a tap has no result after SAVING_SLOW_MS, and never closes it on its own", () => {
    const late = NOON_IST + SAVING_SLOW_MS + 1;
    const state: CardState = { [ID]: sent({ status: "saving", tapId: "t1", answer: "Yes" }) };
    const [first] = planCards(feed({ cards: [], generatedAt: late }), state, late);
    expect(first).toMatchObject({ kind: "edit", next: { status: "saving", warned: true } });
    expect(planCards(feed({ cards: [], generatedAt: late }), { [ID]: (first as { next: SentCard }).next }, late)).toEqual([]);
  });

  it("asks again after LATER_MS, not before", () => {
    const state: CardState = { [ID]: sent({ status: "later" }) };
    expect(planCards(feed(), state, NOON_IST + LATER_MS - 1000)).toEqual([]);
    expect(planCards(feed({ generatedAt: NOON_IST + LATER_MS }), state, NOON_IST + LATER_MS)).toEqual([{ kind: "send", card: card() }]);
  });

  it("forgets a closed card after FORGET_MS, but not while its question is still listed", () => {
    const later = NOON_IST + FORGET_MS + 1;
    const state: CardState = { [ID]: sent({ status: "closed" }) };
    expect(planCards(feed({ cards: [], generatedAt: later }), state, later)).toEqual([{ kind: "forget", id: ID }]);
    expect(planCards(feed({ generatedAt: later }), state, later)).toEqual([]);
  });
});

describe("T-177: own answers and old buttons", () => {
  it("re-sends an open card with an older keyboard once, from a fresh feed, by day", () => {
    const old = sent({ kb: undefined });   // sent before the keyboard changed
    expect(planCards(feed(), { [ID]: old }, NOON_IST)).toEqual([{ kind: "resend", id: ID, card: card(), oldMid: 7 }]);
    expect(planCards(feed(), { [ID]: sent() }, NOON_IST)).toEqual([]);
    expect(planCards(feed(), { [ID]: old }, Date.parse("2026-12-01T18:00:00Z"))).toEqual([]);
    expect(planCards(feed({ generatedAt: NOON_IST - FEED_STALE_MS - 1 }), { [ID]: old }, NOON_IST)).toEqual([]);
  });

  it("knows a key or password from an answer", () => {
    expect(looksLikeSecret("apify_api_Xy12AbCdEfGhIjKlMnOpQrStUv")).toBe(true);
    expect(looksLikeSecret("Yes, call it jobhunt and ship it on Monday 21 Dec")).toBe(false);
  });
});

describe("answerCard", () => {
  it("takes one answer and refuses the second", () => {
    const first = answerCard(sent(), "t1", "Yes", NOON_IST);
    expect(first).toMatchObject({ status: "saving", tapId: "t1" });
    expect(answerCard(first!, "t2", "No", NOON_IST)).toBeNull();
    expect(answerCard(undefined, "t2", "No", NOON_IST)).toBeNull();
  });
});
