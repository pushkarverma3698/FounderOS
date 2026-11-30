/**
 * FounderOS — the screen log: what the founder has seen in Telegram, and what he typed
 * ===================================================================================
 * Every successful Bot API send appends one JSON line, and so does the founder's own text that no
 * command took (src "user"):
 *
 *   {"ts":"<ISO>","chat":"<id>","src":"bot","text":"…","mid":42}    a message (mid = Telegram id)
 *   {"ts":"<ISO>","chat":"<id>","src":"bot","mid":42,"del":true}     that message was deleted
 *
 * Where: /var/log/telegram/founderos.jsonl once setup-claude-routines has made that folder (group
 * users, setgid), so the routines' `telegram-log` reader, running as another user, sees the bot's
 * side of the conversation next to the routines' own reports. The telegram-triage routine reads it
 * every morning and files what needs work as tracker cards. Before that folder exists the log stays
 * in ~/.claude/screen.jsonl, which nothing reads any more (the planner went with the kernel).
 *
 * Writers: installScreenCapture (a grammy transformer on both Bot instances: the polling jobs bot and
 * infra/telegram-send), noteFounderText (the jobs bot's free-text handler), appendScreenEntry (journey
 * scripts). Writing is best-effort and happens after the send succeeded: a lost line costs the triage
 * one message, a thrown one would cost the founder the message itself.
 */

import { AsyncLocalStorage } from "node:async_hooks";
import { existsSync } from "node:fs";
import { appendFile, mkdir, open, rename, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Transformer } from "grammy";
import { childLogger } from "./logger.js";

const log = childLogger({ module: "screen-log" });

interface ScreenEntry {
  /** ISO time the message was sent (or last edited). */
  readonly ts: string;
  /** Telegram chat id, as a string. */
  readonly chat: string;
  /** Who sent it: "bot", "pr-brain", "agent-dispatch", "journey-where", … */
  readonly src: string;
  readonly text: string;
  /** Telegram message id when known: a later line with the same id is an edit of this message. */
  readonly mid?: number;
}

/** One line as written: a message, or a tombstone (`del`) for a deleted message id. */
interface ScreenWrite {
  readonly chat: string;
  readonly src: string;
  readonly text?: string;
  readonly mid?: number;
  readonly del?: true;
}

/** Rotate to `<file>.1` past this size. The routines' telegram-log reads `.1` before the live file. */
export const SCREEN_LOG_MAX_BYTES = 1_048_576;
/** Text kept per line; the planner shows far less (kernel/screen.ts), this only bounds the file. */
const SCREEN_TEXT_MAX_CHARS = 4_000;
const SCREEN_WINDOW_MS = 12 * 3_600_000;
const SCREEN_MAX_ENTRIES = 12;
/** Only the end of the file is read: 12 hours of sends fit many times over. */
const TAIL_BYTES = 256 * 1024;

const SHARED_LOG_DIR = "/var/log/telegram";
/** Group-readable: the reader runs as the routines' user, in the same `users` group. */
const LOG_FILE_MODE = 0o640;

/**
 * <dir>/founderos.jsonl when the shared Telegram log folder exists, else null. The folder is
 * /var/log/telegram, or TELEGRAM_LOG_DIR as for the reader; under vitest only a test-named folder.
 */
export function sharedTelegramLog(env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = existsSync): string | null {
  const dir = env["TELEGRAM_LOG_DIR"] || (env["VITEST"] ? "" : SHARED_LOG_DIR);
  return dir && exists(dir) ? join(dir, "founderos.jsonl") : null;
}

/**
 * FOUNDEROS_SCREEN_LOG, else the shared log, else ~/.claude/screen.jsonl. Null under vitest unless a
 * test names a file or folder: a test that drives a real grammy Api must not append to a real log.
 */
export function screenLogFile(env: NodeJS.ProcessEnv = process.env, exists: (p: string) => boolean = existsSync): string | null {
  const override = env["FOUNDEROS_SCREEN_LOG"];
  if (override) return override;
  const shared = sharedTelegramLog(env, exists);
  if (shared) return shared;
  if (env["VITEST"]) return null;
  return join(homedir(), ".claude", "screen.jsonl");
}

const quiet = new AsyncLocalStorage<true>();

/** Run `fn` with screen capture off. */
export function screenQuiet<T>(fn: () => Promise<T>): Promise<T> {
  return quiet.run(true, fn);
}

/** Append one line; true when it was written. Never throws: the message it describes was already delivered. */
export async function appendScreenEntry(
  entry: ScreenWrite,
  file: string | null = screenLogFile(),
  now: Date = new Date(),
): Promise<boolean> {
  if (!file) return false;
  const line = {
    ts: now.toISOString(),
    chat: entry.chat,
    src: entry.src,
    ...(entry.text === undefined ? {} : { text: entry.text.slice(0, SCREEN_TEXT_MAX_CHARS) }),
    ...(entry.mid === undefined ? {} : { mid: entry.mid }),
    ...(entry.del ? { del: true } : {}),
  };
  try {
    await mkdir(dirname(file), { recursive: true });
    const size = await stat(file).then((s) => s.size, () => 0);
    if (size > SCREEN_LOG_MAX_BYTES) await rename(file, `${file}.1`);
    await appendFile(file, `${JSON.stringify(line)}\n`, { mode: LOG_FILE_MODE });
    return true;
  } catch (err) {
    log.warn({ err: String(err), src: entry.src }, "Screen log write failed — the triage will not see this message"); // allow-failopen: the message is already on the founder's screen; failing here would only lose the send's result
    return false;
  }
}

/**
 * What the founder typed that no command took, for the morning triage. Written only to the shared
 * log, because nothing else reads it; true when it landed there, so the reply can say so truthfully.
 */
export async function noteFounderText(
  entry: { readonly chat: string; readonly text: string; readonly mid?: number },
  file: string | null = sharedTelegramLog(),
): Promise<boolean> {
  return appendScreenEntry({ ...entry, src: "user" }, file);
}

/** The last TAIL_BYTES of a file, without its first (possibly cut) line. "" when the file is missing. */
async function tail(file: string): Promise<string> {
  let handle;
  try {
    handle = await open(file, "r");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw err;
  }
  try {
    const { size } = await handle.stat();
    const start = Math.max(0, size - TAIL_BYTES);
    const buf = Buffer.alloc(size - start);
    await handle.read(buf, 0, buf.length, start);
    const text = buf.toString("utf8");
    return start === 0 ? text : text.slice(text.indexOf("\n") + 1);
  } finally {
    await handle.close();
  }
}

function parseLine(raw: string): (ScreenWrite & { ts: string }) | null {
  let v: unknown;
  try {
    v = JSON.parse(raw);
  } catch {
    return null;
  }
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (typeof o["ts"] !== "string" || Number.isNaN(Date.parse(o["ts"]))) return null;
  if (typeof o["chat"] !== "string" || typeof o["src"] !== "string") return null;
  const mid = typeof o["mid"] === "number" && Number.isInteger(o["mid"]) ? o["mid"] : undefined;
  if (o["del"] === true) return mid === undefined ? null : { ts: o["ts"], chat: o["chat"], src: o["src"], mid, del: true };
  if (typeof o["text"] !== "string") return null;
  return { ts: o["ts"], chat: o["chat"], src: o["src"], text: o["text"], ...(mid === undefined ? {} : { mid }) };
}

/**
 * What `chat` has seen in the last `windowMs`, oldest first, at most `max` entries. An edit replaces
 * the earlier text of the same message id, a delete removes it, and lines that do not parse are
 * skipped. Throws only when the file exists and cannot be read.
 */
export async function readScreen(
  chat: string,
  now: Date,
  opts: { file?: string | null; windowMs?: number; max?: number } = {},
): Promise<ScreenEntry[]> {
  const file = opts.file === undefined ? screenLogFile() : opts.file;
  if (!file) return [];
  const since = now.getTime() - (opts.windowMs ?? SCREEN_WINDOW_MS);
  let text = await tail(file);
  // Right after a rotation the live file holds almost nothing: read the rotated one first.
  if (text.length < TAIL_BYTES) text = `${await tail(`${file}.1`)}\n${text}`;

  const byKey = new Map<string, ScreenEntry>();
  let anon = 0;
  for (const raw of text.split("\n")) {
    if (!raw.trim()) continue;
    const e = parseLine(raw);
    if (!e || e.chat !== chat) continue;
    const t = Date.parse(e.ts);
    if (t < since || t > now.getTime() + 60_000) continue;
    const key = e.mid === undefined ? `anon:${anon++}` : `mid:${e.mid}`;
    if (e.del) {
      byKey.delete(key);
      continue;
    }
    // An edit moves the message to its edit time, so the list stays in the order of the times shown.
    byKey.delete(key);
    byKey.set(key, { ts: e.ts, chat: e.chat, src: e.src, text: e.text!, ...(e.mid === undefined ? {} : { mid: e.mid }) });
  }
  return [...byKey.values()].slice(-(opts.max ?? SCREEN_MAX_ENTRIES));
}

const TEXT_METHODS = new Set(["sendMessage", "editMessageText"]);
const CAPTION_METHODS = new Set(["sendPhoto", "sendDocument", "sendVideo", "sendAnimation", "editMessageCaption"]);

/** The screen line one successful Bot API call implies, or null when it put nothing on a chat screen. */
export function screenEntryFromCall(method: string, payload: unknown, result: unknown, src: string): ScreenWrite | null {
  if (typeof payload !== "object" || payload === null) return null;
  const p = payload as Record<string, unknown>;
  const chatId = p["chat_id"];
  if (typeof chatId !== "string" && typeof chatId !== "number") return null; // inline messages have no chat
  const chat = String(chatId);
  const fromResult =
    typeof result === "object" && result !== null ? (result as Record<string, unknown>)["message_id"] : undefined;
  const midRaw = p["message_id"] ?? fromResult;
  const mid = typeof midRaw === "number" ? midRaw : undefined;
  if (method === "deleteMessage") return mid === undefined ? null : { chat, src, mid, del: true };
  const text = TEXT_METHODS.has(method) ? p["text"] : CAPTION_METHODS.has(method) ? p["caption"] : undefined;
  if (typeof text !== "string" || text === "") return null;
  return { chat, src, text, ...(mid === undefined ? {} : { mid }) };
}

interface TransformableApi {
  config?: { use?: (t: Transformer) => void };
}

/**
 * Log every successful send on this Bot API, except those inside screenQuiet. Without an explicit
 * `file` the target is resolved per send, so a shared log folder created after boot is picked up.
 */
export function installScreenCapture(api: TransformableApi, src: string, file?: string | null): void {
  if (file === null || typeof api?.config?.use !== "function") return; // a mocked grammy has no transformer hook
  const capture: Transformer = async (prev, method, payload, signal) => {
    const res = await prev(method, payload, signal);
    if (res.ok && !quiet.getStore()) {
      const entry = screenEntryFromCall(method, payload, res.result, src);
      if (entry) await appendScreenEntry(entry, file ?? screenLogFile());
    }
    return res;
  };
  api.config.use(capture);
}
