/**
 * Text no handler takes (T-14): the founder's own DM line goes to the shared Telegram log, where the
 * morning triage routine turns it into a tracker card, and the reply says so. Anyone else's text, and
 * anything in a group (the family chat), is answered as before and never written down.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

vi.mock("../../../src/infra/logger.js", () => ({
  logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const { registerJobsHandlers, unhandledTextReply } = await import("../../../src/jobs/bot.js");
const { buildChatAccessConfig } = await import("../../../src/gateway/chat-access.js");

type Handler = (ctx: unknown) => Promise<void>;
const OWNER = 6_000_001;
const WIFE = 6_000_002;
const GROUP = -5_000_001;

function textHandler(): Handler {
  const handlers = new Map<string, Handler>();
  const bot = { use: vi.fn(), command: vi.fn(), on: vi.fn((e: string, h: Handler) => handlers.set(e, h)), catch: vi.fn() };
  registerJobsHandlers(bot as never, buildChatAccessConfig({ primaryChatId: String(OWNER), answerAllChatIds: String(GROUP) }));
  return handlers.get("message:text")!;
}

function ctx(chat: { id: number; type: string }, fromId: number, text: string, mid = 41) {
  const replies: string[] = [];
  return {
    replies,
    value: { chat, from: { id: fromId }, me: { id: 9, username: "jobs_bot" }, message: { text, message_id: mid }, reply: vi.fn(async (t: string) => void replies.push(t)) },
  };
}

let dir: string;
const logFile = () => join(dir, "founderos.jsonl");
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "tg-log-"));
  process.env["TELEGRAM_LOG_DIR"] = dir;
});
afterEach(() => {
  delete process.env["TELEGRAM_LOG_DIR"];
  rmSync(dir, { recursive: true, force: true });
});

describe("free text to the jobs bot", () => {
  const handle = textHandler();

  it("writes the founder's DM line to the shared log as src user and tells him the triage has it", async () => {
    const c = ctx({ id: OWNER, type: "private" }, OWNER, "idea: show the salary range on /fresh", 77);
    await handle(c.value);
    const rows = readFileSync(logFile(), "utf8").trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(rows).toEqual([expect.objectContaining({ chat: String(OWNER), src: "user", text: "idea: show the salary range on /fresh", mid: 77 })]);
    expect(c.replies).toEqual([unhandledTextReply("idea:", false, true)]);
    expect(c.replies[0]).toMatch(/morning triage/);
  });

  it("never writes down text from the family group, his own included", async () => {
    for (const from of [OWNER, WIFE]) await handle(ctx({ id: GROUP, type: "group" }, from, "what's for dinner").value);
    expect(existsSync(logFile())).toBe(false);
  });

  it("keeps the old hint when the shared log is not there yet", async () => {
    process.env["TELEGRAM_LOG_DIR"] = join(dir, "missing");
    const c = ctx({ id: OWNER, type: "private" }, OWNER, "hello");
    await handle(c.value);
    expect(c.replies).toEqual([unhandledTextReply("hello", false, false)]);
    expect(c.replies[0]).not.toMatch(/triage/);
  });
});

describe("unhandledTextReply", () => {
  it("names an unknown command, and never claims a note it did not make", () => {
    expect(unhandledTextReply("/stats", true, false)).toBe("/stats isn't a command I know. /commands lists them.");
    expect(unhandledTextReply("hi", false, false)).toBe("I answer job commands only, for example /fresh, /jobs or /draft 1. /commands lists them.");
    expect(unhandledTextReply("hi", false, true)).toMatch(/^Noted\. The morning triage/);
  });
});
