/** T-31: decision cards through the jobs bot's own handlers and the shared folder. */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../../../src/infra/logger.js", () => ({
  logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const { registerJobsHandlers } = await import("../../../src/jobs/bot.js");
const { buildChatAccessConfig } = await import("../../../src/gateway/chat-access.js");
const { syncCards } = await import("../../../src/gateway/decision-loop.js");

type Handler = (ctx: unknown) => Promise<void>;
const OWNER = 6_000_001;
const WIFE = 6_000_002;
const GROUP = -5_000_001;
const NOON_IST = Date.parse("2026-12-01T06:30:00Z");
const ID = "0123456789";
const CARD = { id: ID, project: "founderos-jobs", label: "Job hunt", question: "May I rename it?", ifNothing: "If you do nothing, this waits.", buttons: [{ key: "yes", label: "Yes" }] };

const handlers = new Map<string, Handler>();
registerJobsHandlers(
  { use: vi.fn(), command: vi.fn(), on: vi.fn((e: string, h: Handler) => handlers.set(e, h)), catch: vi.fn() } as never,
  buildChatAccessConfig({ primaryChatId: String(OWNER), answerAllChatIds: String(GROUP) }),
);

let dir: string;
let api: { sendMessage: ReturnType<typeof vi.fn>; editMessageText: ReturnType<typeof vi.fn>; deleteMessage: ReturnType<typeof vi.fn> };
const writeFeed = (over: object = {}): void =>
  writeFileSync(join(dir, "feed.json"), JSON.stringify({ generatedAt: NOON_IST, readProjects: ["founderos-jobs"], cards: [CARD], results: {}, ...over }));
const taps = (): Record<string, unknown>[] =>
  existsSync(join(dir, "taps.jsonl")) ? readFileSync(join(dir, "taps.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>) : [];
const cards = (): Record<string, { status: string; mid: number }> => JSON.parse(readFileSync(join(dir, "cards.json"), "utf8")) as Record<string, { status: string; mid: number }>;
const sync = (now = NOON_IST): Promise<void> => syncCards(api as never, String(OWNER), now);

function tapCtx(data: string, from = OWNER, chat = { id: OWNER, type: "private" }) {
  return { chat, from: { id: from }, api, callbackQuery: { data }, answerCallbackQuery: vi.fn(async () => undefined) };
}
function replyCtx(text: string, toMid: number | undefined, from = OWNER, chat = { id: OWNER, type: "private" }) {
  return { chat, from: { id: from }, api, me: { id: 9, username: "jobs_bot" }, message: { text, message_id: 41, ...(toMid ? { reply_to_message: { message_id: toMid } } : {}) }, reply: vi.fn(async () => undefined) };
}
const tap = async (c: ReturnType<typeof tapCtx>): Promise<void> => handlers.get("callback_query:data")!(c);

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "decisions-"));
  process.env["DECISIONS_DIR"] = dir;
  let mid = 100;
  api = { sendMessage: vi.fn(async () => ({ message_id: ++mid })), editMessageText: vi.fn(async () => true), deleteMessage: vi.fn(async () => true) };
});
afterEach(() => {
  delete process.env["DECISIONS_DIR"];
  rmSync(dir, { recursive: true, force: true });
});

describe("decision cards", () => {
  it("sends the card to the founder's own chat with buttons, once across restarts", async () => {
    writeFeed();
    await sync();
    await sync();
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    const [chat, text, opts] = api.sendMessage.mock.calls[0]!;
    expect(chat).toBe(String(OWNER));
    expect(text).toContain("May I rename it?");
    expect(opts).toMatchObject({ parse_mode: "HTML", reply_markup: { inline_keyboard: [[{ callback_data: `dq:${ID}:yes` }], [{ callback_data: `dq:${ID}:own` }], [{ callback_data: `dq:${ID}:later` }]] } });
  });

  it("does nothing when the worker has not made the folder or the feed", async () => {
    await sync();
    process.env["DECISIONS_DIR"] = join(dir, "missing");
    await sync();
    expect(api.sendMessage).not.toHaveBeenCalled();
  });

  it("one tap writes one line and shows Saving; the second tap writes nothing; the worker's result closes it", async () => {
    writeFeed();
    await sync();
    const c = tapCtx(`dq:${ID}:yes`);
    await tap(c);
    const again = tapCtx(`dq:${ID}:yes`);
    await tap(again);
    expect(taps()).toEqual([expect.objectContaining({ cardId: ID, key: "yes", note: null })]);
    expect(again.answerCallbackQuery).toHaveBeenCalledWith({ text: "Already answered." });
    expect(api.editMessageText).toHaveBeenLastCalledWith(String(OWNER), 101, expect.stringContaining("Saving: Yes"), expect.objectContaining({ reply_markup: { inline_keyboard: [] } }));
    writeFeed({ cards: [], results: { [String(taps()[0]!["tapId"])]: { ok: true, text: "Saved. Your answer: Yes." } } });
    await sync();
    expect(api.editMessageText).toHaveBeenLastCalledWith(String(OWNER), 101, expect.stringContaining("Saved. Your answer: Yes."), expect.anything());
    expect(cards()[ID]!.status).toBe("closed");
  });

  it("two taps at the same moment still write one line", async () => {
    writeFeed();
    await sync();
    await Promise.all([tap(tapCtx(`dq:${ID}:yes`)), tap(tapCtx(`dq:${ID}:yes`))]);
    expect(taps()).toHaveLength(1);
  });

  it("nobody else can answer: not another person, not the family group", async () => {
    writeFeed();
    await sync();
    await tap(tapCtx(`dq:${ID}:yes`, WIFE, { id: WIFE, type: "private" }));
    await tap(tapCtx(`dq:${ID}:yes`, OWNER, { id: GROUP, type: "group" }));
    await handlers.get("message:text")!(replyCtx("take it", 101, WIFE, { id: WIFE, type: "private" }));
    expect(taps()).toEqual([]);
  });

  it("a typed reply to the card is the answer; a plain message is not", async () => {
    writeFeed();
    await sync();
    await handlers.get("message:text")!(replyCtx("hello there", undefined));
    expect(taps()).toEqual([]);
    const c = replyCtx("Call it jobhunt", 101);
    await handlers.get("message:text")!(c);
    expect(taps()).toEqual([expect.objectContaining({ cardId: ID, key: null, note: "Call it jobhunt" })]);
    expect(c.reply).not.toHaveBeenCalled();
  });

  it("My own answer asks him to type it, and the typed reply is the answer (T-177)", async () => {
    writeFeed();
    await sync();
    const c = tapCtx(`dq:${ID}:own`);
    await tap(c);
    expect(taps()).toEqual([]);
    expect(c.answerCallbackQuery).toHaveBeenCalledWith({ text: "Type your answer below." });
    const [chat, prompt, opts] = api.sendMessage.mock.calls[1]!;
    expect(chat).toBe(String(OWNER));
    expect(prompt).toContain("May I rename it?");
    expect(opts).toMatchObject({ reply_markup: { force_reply: true } });
    await handlers.get("message:text")!(replyCtx("Call it jobhunt", 102));
    expect(taps()).toEqual([expect.objectContaining({ cardId: ID, key: null, note: "Call it jobhunt" })]);
  });

  it("a typed key or password is never saved, and his message is deleted (T-177)", async () => {
    writeFeed();
    await sync();
    const c = replyCtx("apify_api_Xy12AbCdEfGhIjKlMnOpQrStUv", 101);
    await handlers.get("message:text")!(c);
    expect(taps()).toEqual([]);
    expect(api.deleteMessage).toHaveBeenCalledWith(String(OWNER), 41);
    expect(c.reply).toHaveBeenCalledWith(expect.stringContaining("Not saved"));
    expect(cards()[ID]!.status).toBe("open");
  });

  it("an open card sent with the old buttons is sent again with the new ones, and the old copy goes (T-177)", async () => {
    writeFeed();
    writeFileSync(join(dir, "cards.json"), JSON.stringify({ [ID]: { mid: 55, card: CARD, status: "open", at: NOON_IST } }));
    await sync();
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(api.sendMessage.mock.calls[0]![2]).toMatchObject({ reply_markup: { inline_keyboard: [[{ callback_data: `dq:${ID}:yes` }], [{ callback_data: `dq:${ID}:own` }], [{ callback_data: `dq:${ID}:later` }]] } });
    expect(api.deleteMessage).toHaveBeenCalledWith(String(OWNER), 55);
    expect(cards()[ID]).toMatchObject({ mid: 101, status: "open", kb: 2 });
    await sync();
    expect(api.sendMessage).toHaveBeenCalledTimes(1);   // once
  });

  it("Not now writes no tap and asks again the next day", async () => {
    writeFeed();
    await sync();
    await tap(tapCtx(`dq:${ID}:later`));
    expect(taps()).toEqual([]);
    expect(cards()[ID]!.status).toBe("later");
  });

  it("sentAt stays the first ask through Not now, the second ask and the close (T-188)", async () => {
    const sentAt = (): unknown => (cards()[ID] as unknown as { sentAt?: number }).sentAt;
    const nextDay = NOON_IST + 25 * 3_600_000;
    writeFeed();
    await sync();
    expect(sentAt()).toBe(NOON_IST);
    const state = JSON.parse(readFileSync(join(dir, "cards.json"), "utf8")) as Record<string, object>;
    writeFileSync(join(dir, "cards.json"), JSON.stringify({ [ID]: { ...state[ID], status: "later", at: NOON_IST } }));
    writeFeed({ generatedAt: nextDay });
    await sync(nextDay);
    expect(api.sendMessage).toHaveBeenCalledTimes(2);
    expect(sentAt()).toBe(NOON_IST);
    await tap(tapCtx(`dq:${ID}:yes`));
    writeFeed({ generatedAt: nextDay, cards: [], results: { [String(taps()[0]!["tapId"])]: { ok: true, text: "Saved." } } });
    await sync(nextDay);
    expect(cards()[ID]!.status).toBe("closed");
    expect(sentAt()).toBe(NOON_IST);
  });

  it("an urgent card in the feed is sent although five cards are open (T-179)", async () => {
    const others = Array.from({ length: 6 }, (_, n) => ({ ...CARD, id: `${n}`.repeat(10) }));
    writeFeed({ cards: others });
    await sync();
    expect(api.sendMessage).toHaveBeenCalledTimes(5);
    writeFeed({ cards: [{ ...CARD, question: "Pay the bill.", urgent: true }, ...others] });
    await sync();
    expect(api.sendMessage).toHaveBeenCalledTimes(6);
    expect(api.sendMessage.mock.calls[5]![1]).toContain("Pay the bill.");
  });

  it("Show my cards sends every waiting card again, oldest first, and the new copies answer (T-180)", async () => {
    const other = { ...CARD, id: "b".repeat(10), question: "May I delete it?" };
    writeFeed();
    await sync();
    writeFeed({ cards: [CARD, other] });
    await sync(NOON_IST + 60_000);
    await tap(tapCtx(`dq:${ID}:later`));
    const c = tapCtx("dq:show");
    await tap(c);
    expect(c.answerCallbackQuery).toHaveBeenCalledWith({ text: "Your cards are below." });
    expect(api.sendMessage.mock.calls.slice(2).map((m) => String(m[1]).includes("rename"))).toEqual([true, false]);
    expect(api.deleteMessage.mock.calls.map((m) => m[1])).toEqual([101, 102]);
    expect([cards()[ID]!.status, cards()[ID]!.mid, cards()[other.id]!.mid]).toEqual(["open", 103, 104]);
    await tap(tapCtx(`dq:${ID}:yes`));
    expect(taps()).toHaveLength(1);
    const again = tapCtx("dq:show");
    await tap(again);
    expect(api.sendMessage).toHaveBeenCalledTimes(5);
  });

  it("Show my cards says when nothing waits, and works for nobody else (T-180)", async () => {
    const c = tapCtx("dq:show");
    await tap(c);
    expect(c.answerCallbackQuery).toHaveBeenCalledWith({ text: "Nothing waits for you." });
    writeFeed();
    await sync();
    await tap(tapCtx("dq:show", 777, { id: 777, type: "private" }));
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
  });

  it("says so when the tap cannot be written, and the card stays open", async () => {
    writeFeed();
    await sync();
    writeFileSync(join(dir, "taps.jsonl"), "");
    chmodSync(join(dir, "taps.jsonl"), 0o400);
    const c = tapCtx(`dq:${ID}:yes`);
    await tap(c);
    if (process.getuid?.() === 0) return; // root ignores file modes
    expect(c.answerCallbackQuery).toHaveBeenCalledWith({ text: "Could not save that. Tap again in a minute." });
    expect(cards()[ID]!.status).toBe("open");
  });

  it("a damaged feed or state file sends nothing and closes nothing", async () => {
    writeFeed();
    await sync();
    writeFeed({ cards: [{ id: "x" }] });
    await expect(sync()).rejects.toThrow(/wrong shape/);
    writeFeed();
    writeFileSync(join(dir, "cards.json"), "{");
    await expect(sync()).rejects.toThrow();
    expect(api.sendMessage).toHaveBeenCalledTimes(1);
    expect(api.editMessageText).not.toHaveBeenCalled();
  });
});
