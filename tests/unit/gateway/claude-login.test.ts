/**
 * /login, end to end through the jobs bot's own handlers, against a real node:net helper on a temp
 * socket and a fake Telegram context. The point: the code, the link and the email never reach a log
 * or the founder-text note, every message of the flow is sent quiet, and nothing else is taken as a code.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { LINK, startFakeHelper, type Conn, type FakeHelper } from "../../helpers/login-helper-server.js";

const logged: unknown[][] = [];
const spy = (...a: unknown[]): void => void logged.push(a);
vi.mock("../../../src/infra/logger.js", () => {
  const l = { info: spy, warn: spy, error: spy, debug: spy };
  return { logger: { child: () => l }, childLogger: () => l };
});
let quietDepth = 0;
const noteFounderText = vi.fn(async () => true);
vi.mock("../../../src/infra/screen-log.js", () => ({
  screenQuiet: async <T>(fn: () => Promise<T>): Promise<T> => {
    quietDepth += 1;
    try {
      return await fn();
    } finally {
      quietDepth -= 1;
    }
  },
  noteFounderText: (...a: unknown[]) => noteFounderText(...(a as [])),
  installScreenCapture: vi.fn(),
}));

const { registerJobsHandlers } = await import("../../../src/jobs/bot.js");
const { buildChatAccessConfig } = await import("../../../src/gateway/chat-access.js");
const login = await import("../../../src/gateway/claude-login.js");

type Handler = (ctx: unknown) => Promise<void>;
const OWNER = 6_000_001;
const OTHER = 6_000_002;
const GROUP = -5_000_001;
const GOOD = `${"A".repeat(24)}#${"B".repeat(24)}`;
const EMAIL = LINK.email;
const PRIVATE = { id: OWNER, type: "private" };

const handlers = new Map<string, Handler>();
const commands = new Map<string, Handler>();
const bot = { use: vi.fn(), command: vi.fn((n: string, h: Handler) => commands.set(n, h)), on: vi.fn((e: string, h: Handler) => handlers.set(e, h)), catch: vi.fn() };
registerJobsHandlers(bot as never, buildChatAccessConfig({ primaryChatId: String(OWNER), allowedChatIds: String(GROUP), ownerUserId: String(OWNER) }));

interface Sent {
  text: string;
  opts: Record<string, unknown>;
  quiet: boolean;
}
function mkctx(o: { chat?: { id: number; type: string }; from?: number; text?: string; data?: string; deleteFails?: boolean; order?: string[] }) {
  const sent: Sent[] = [];
  const toasts: string[] = [];
  const deleteMessage = vi.fn(async () => {
    o.order?.push("delete");
    if (o.deleteFails) throw new Error("message can't be deleted");
    return true;
  });
  const reply = vi.fn(async (text: string, opts: Record<string, unknown> = {}) => {
    o.order?.push(`reply:${text.slice(0, 12)}`);
    sent.push({ text, opts, quiet: quietDepth > 0 });
    return { message_id: 1 };
  });
  const value = {
    chat: o.chat ?? PRIVATE,
    from: { id: o.from ?? OWNER },
    me: { id: 9, username: "jobs_bot" },
    message: o.text === undefined ? undefined : { text: o.text, message_id: 55 },
    callbackQuery: o.data === undefined ? undefined : { data: o.data },
    reply,
    deleteMessage,
    answerCallbackQuery: vi.fn(async (a: { text: string }) => void toasts.push(a.text)),
  };
  return { value, sent, toasts, deleteMessage };
}

let helper: FakeHelper;
let codeReply: (req: Record<string, unknown>, c: Conn) => void;
const statusAccounts = [
  { profile: "main", email: "a&b@example.test", loggedIn: true, loginExpiresAt: "2026-12-23T10:00:00Z" },
  { profile: "alt", email: EMAIL, loggedIn: false, loginExpiresAt: null },
  { profile: "alt2", email: null, loggedIn: true, loginExpiresAt: "2026-12-31T20:00:00Z" },
];

beforeEach(async () => {
  // the replies compare sign-in dates with today; only Date is faked, the socket timeouts stay real
  vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-20T10:00:00Z") });
  logged.length = 0;
  noteFounderText.mockClear();
  codeReply = (req, c) => c.send(String(req["code"]).includes("#") ? { event: "done", loginExpiresAt: "2026-12-23T10:00:00Z", restarted: 2, busy: 0 } : { event: "incomplete" });
  helper = await startFakeHelper((req, c) => {
    if (req["op"] === "status") c.send({ event: "status", accounts: statusAccounts });
    else if (req["op"] === "login") c.send(LINK);
    else codeReply(req, c);
  });
  process.env["CLAUDE_LOGIN_SOCKET"] = helper.path;
  login.setLoginClientOptionsForTest({ connectTimeoutMs: 300, replyTimeoutMs: 400, codeTimeoutMs: 400 });
});
afterEach(async () => {
  login.closeLoginAttempt();
  delete process.env["CLAUDE_LOGIN_SOCKET"];
  login.setLoginClientOptionsForTest({});
  await helper.stop();
  vi.useRealTimers();
});

const run = (name: string, c: ReturnType<typeof mkctx>) => commands.get(name)!(c.value);
const text = (c: ReturnType<typeof mkctx>) => handlers.get("message:text")!(c.value);
const tap = (c: ReturnType<typeof mkctx>) => handlers.get("callback_query:data")!(c.value);
const tick = (ms = 40) => new Promise((r) => setTimeout(r, ms));

describe("/login", () => {
  it("lists the accounts with email and date, escaped, one button each", async () => {
    const c = mkctx({ text: "/login" });
    await run("login", c);
    const m = c.sent[0]!;
    expect(m.text).toContain("<b>main</b> (a&amp;b@example.test): signed in until 23 Dec");
    expect(m.text).toContain(`<b>alt</b> (${EMAIL}): ended`);
    expect(m.text).toContain("<b>alt2</b>: signed in until 1 Jan"); // 20:00Z on 31 Dec is already 1 Jan in India
    expect(JSON.stringify(m.opts)).toContain('"callback_data":"cl:main"');
    expect(JSON.stringify(m.opts)).toContain('"callback_data":"cl:alt2"');
  });

  it("/login main skips the list and shows email, button and the 10 minutes", async () => {
    const c = mkctx({ text: "/login main" });
    await run("login", c);
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]!.text).toContain(`<b>${EMAIL}</b>`);
    expect(c.sent[0]!.text).toContain("Paste the code here within 10 minutes");
    expect(JSON.stringify(c.sent[0]!.opts)).toContain(LINK.url);
    expect(helper.conns).toHaveLength(1); // no status call
  });

  it("answers an invalid account syntax without touching the helper, and an unknown profile when the helper refuses", async () => {
    const bad = mkctx({ text: "/login bad!name" });
    await run("login", bad);
    expect(bad.sent[0]!.text).toMatch(/do not know that account/);
    expect(helper.conns).toHaveLength(0);

    await helper.stop();
    helper = await startFakeHelper((_r, c) => c.send({ event: "failed", reason: "bad_request" }));
    process.env["CLAUDE_LOGIN_SOCKET"] = helper.path;
    const unknown = mkctx({ text: "/login nope" });
    await run("login", unknown);
    expect(unknown.sent[0]!.text).toMatch(/do not know that account/);
  });

  it("supports agy accounts with Google OAuth URL, empty email, callback URL code, and no phone-session text", async () => {
    await helper.stop();
    const agyUrl = "https://accounts.google.com/o/oauth2/auth?client_id=123&state=AGYSTATE";
    const cbCode = "https://antigravity.google/oauth-callback?code=4/0Abco6UmSECRET&state=AGYSTATE";
    const seen: unknown[] = [];
    helper = await startFakeHelper((req, c) => {
      seen.push(req);
      if (req["op"] === "status") {
        c.send({ event: "status", accounts: [{ profile: "agy-2", harness: "agy", email: null, loggedIn: false, loginExpiresAt: null }] });
      } else if (req["op"] === "login") {
        c.send({ event: "link", url: agyUrl, email: "", harness: "agy", expiresInSec: 600 });
      } else {
        c.send({ event: "done", loginExpiresAt: null, restarted: 0, busy: 0, harness: "agy" });
      }
    });
    process.env["CLAUDE_LOGIN_SOCKET"] = helper.path;

    const list = mkctx({ text: "/login" });
    await run("login", list);
    expect(list.sent[0]!.text).toContain("<b>agy-2</b> [agy]: ended");
    expect(JSON.stringify(list.sent[0]!.opts)).toContain('"callback_data":"cl:agy-2"');

    const start = mkctx({ text: "/login agy-2" });
    await run("login", start);
    expect(start.sent[0]!.text).toContain("Sign in <b>agy-2</b>\n");
    expect(start.sent[0]!.text).not.toContain("with this email:");
    expect(JSON.stringify(start.sent[0]!.opts)).toContain(agyUrl);

    const paste = mkctx({ text: cbCode });
    await text(paste);
    expect(paste.deleteMessage).toHaveBeenCalledOnce();
    expect(paste.sent.at(-1)!.text).toBe("Signed in.");
    expect(seen).toContainEqual({ op: "code", code: cbCode });
  });

  it("/account lists provider buttons, adds a deepseek key account with auto-delete and zero logging, and refuses non-founder", async () => {
    const refused = mkctx({ chat: { id: GROUP, type: "group" }, from: OWNER, text: "/account" });
    await run("account", refused);
    expect(refused.sent[0]!.text).toBe(login.REFUSED_TEXT);

    const menu = mkctx({ text: "/account" });
    await run("account", menu);
    const kb = JSON.stringify(menu.sent[0]!.opts);
    expect(kb).toContain('"callback_data":"ac:claude"');
    expect(kb).toContain('"callback_data":"ac:agy"');
    expect(kb).toContain('"callback_data":"ac:deepseek"');

    await helper.stop();
    const seen: unknown[] = [];
    helper = await startFakeHelper((req, c) => {
      seen.push(req);
      if (req["op"] === "add") {
        c.send({ event: "key_prompt", profile: "deepseek-1", harness: "deepseek", expiresInSec: 600 });
      } else {
        c.send({ event: "done", loginExpiresAt: null, restarted: 0, busy: 0, harness: "deepseek", profile: "deepseek-1" });
      }
    });
    process.env["CLAUDE_LOGIN_SOCKET"] = helper.path;

    const add = mkctx({ data: "ac:deepseek" });
    await tap(add);
    expect(add.sent[0]!.text).toContain("Add <b>deepseek-1</b> [deepseek]");
    expect(add.sent[0]!.text).toContain("Paste the API key");

    const apiKey = "sk-deepseek-SUPERSECRETKEY999";
    const paste = mkctx({ text: apiKey });
    await text(paste);
    expect(paste.deleteMessage).toHaveBeenCalledOnce();
    expect(paste.sent.at(-1)!.text).toBe("Signed in.");
    expect(seen).toEqual([{ op: "add", harness: "deepseek" }, { op: "key", key: apiKey }]);
    expect(JSON.stringify(logged)).not.toContain(apiKey);
  });

  it("a tap on the list button starts the attempt", async () => {
    const c = mkctx({ data: "cl:alt" });
    await tap(c);
    expect(c.sent[0]!.text).toContain("Paste the code here");
    expect(helper.conns).toHaveLength(1);
  });

  it("refuses a link that is not https on a Claude host", async () => {
    await helper.stop();
    for (const url of ["http://claude.ai/x", "https://claude.ai.evil.test/x", "https://evil.test/claude.ai", "javascript:alert(1)"]) {
      helper = await startFakeHelper((_r, c) => c.send({ ...LINK, url }));
      process.env["CLAUDE_LOGIN_SOCKET"] = helper.path;
      const c = mkctx({ text: "/login main" });
      await run("login", c);
      expect(c.sent[0]!.text).toBe(login.failureText("unavailable"));
      expect(JSON.stringify(c.sent)).not.toContain(url);
      await helper.stop();
    }
    helper = await startFakeHelper(() => undefined);
  });
});

describe("who may use it", () => {
  it.each([
    ["the family group", { chat: { id: GROUP, type: "group" }, from: OTHER }],
    ["the founder in a group", { chat: { id: GROUP, type: "group" }, from: OWNER }],
    ["another user in a private chat", { chat: { id: OTHER, type: "private" }, from: OTHER }],
  ])("%s gets one line and the helper is never called", async (_n, who) => {
    const c = mkctx({ ...who, text: "/login main" });
    await run("login", c);
    expect(c.sent.map((s) => s.text)).toEqual([login.REFUSED_TEXT]);
    const t = mkctx({ ...who, text: "/login" });
    await run("login", t);
    const cb = mkctx({ ...who, data: "cl:main" });
    await tap(cb);
    expect(cb.toasts).toHaveLength(1);
    expect(cb.sent).toHaveLength(0);
    expect(helper.conns).toHaveLength(0);
  });

  it("a code pasted by someone else is not taken", async () => {
    await run("login", mkctx({ text: "/login main" }));
    const c = mkctx({ chat: { id: OTHER, type: "private" }, from: OTHER, text: GOOD });
    await text(c);
    expect(c.deleteMessage).not.toHaveBeenCalled();
    expect(helper.conns).toHaveLength(1);
  });
});

describe("pasting the code", () => {
  it("deletes the message before saying Signing in, then reports the date and the phone sessions", async () => {
    await run("login", mkctx({ text: "/login main" }));
    const order: string[] = [];
    const c = mkctx({ text: GOOD, order });
    await text(c);
    expect(order[0]).toBe("delete");
    expect(c.sent.map((s) => s.text)).toEqual(["Signing in…", "Signed in until 23 Dec. 2 phone sessions were restarted and use the new sign-in."]);
    expect(noteFounderText).not.toHaveBeenCalled();
    await tick();
    expect(helper.conns[0]!.closed).toBe(true); // the finished attempt is closed
    const late = mkctx({ text: GOOD });
    await text(late);
    expect(late.sent[0]!.text).toBe(login.OVER_TEXT);
  });

  it("says what happened to sessions in use", () => {
    expect(login.doneText({ loginExpiresAt: "2026-12-23T10:00:00Z", restarted: 0, busy: 1 })).toBe("Signed in until 23 Dec. 1 phone session is in use, so I left it running. The nightly restart moves it to the new sign-in.");
    expect(login.doneText({ loginExpiresAt: null, restarted: 0, busy: 0 })).toBe("Signed in. No phone sessions were running.");
  });

  it("an incomplete code keeps the attempt open for the next one", async () => {
    await run("login", mkctx({ text: "/login main" }));
    const first = mkctx({ text: "A".repeat(30) });
    await text(first);
    expect(first.deleteMessage).toHaveBeenCalledOnce();
    expect(first.sent.at(-1)!.text).toBe(login.INCOMPLETE_TEXT);
    const second = mkctx({ text: GOOD });
    await text(second);
    expect(second.sent.at(-1)!.text).toMatch(/^Signed in until 23 Dec/);
  });

  it.each(["bad_request", "busy", "unavailable", "rejected", "wrong_account", "expired", "not_saved"] as const)("failure %s is reported in its own words and the code is deleted", async (reason) => {
    codeReply = (_r, c) => c.send({ event: "failed", reason });
    await run("login", mkctx({ text: "/login main" }));
    const c = mkctx({ text: GOOD });
    await text(c);
    expect(c.deleteMessage).toHaveBeenCalledOnce();
    expect(c.sent.at(-1)!.text).toBe(login.failureText(reason));
    expect(c.sent.at(-1)!.text).not.toMatch(/Delete it yourself/);
  });

  it("every failure reason has its own wording, in plain words", () => {
    const reasons = ["bad_request", "busy", "unavailable", "rejected", "wrong_account", "verification_required", "already_exists", "needs_provision", "expired", "not_saved", "not_answering"] as const;
    const texts = reasons.map((r) => login.failureText(r));
    expect(new Set(texts).size).toBe(reasons.length);
    for (const t of texts) expect(t).not.toMatch(/socket|profile|oauth/i);
    expect(login.failureText("not_answering")).toContain("The server's sign-in helper is not answering");
  });

  it("tells him to delete the message himself when deleting fails, on success and on failure", async () => {
    await run("login", mkctx({ text: "/login main" }));
    const ok = mkctx({ text: GOOD, deleteFails: true });
    await text(ok);
    expect(ok.sent.at(-1)!.text).toContain(login.DELETE_FAILED_TEXT);
    expect(ok.sent.at(-1)!.text).toMatch(/^Signed in/);

    codeReply = (_r, c) => c.send({ event: "failed", reason: "rejected" });
    await run("login", mkctx({ text: "/login main" }));
    const bad = mkctx({ text: GOOD, deleteFails: true });
    await text(bad);
    expect(bad.sent.at(-1)!.text).toBe(`${login.failureText("rejected")}\n\n${login.DELETE_FAILED_TEXT}`);
  });

  it("a late code with no attempt open is deleted, answered, and not logged or noted", async () => {
    const c = mkctx({ text: GOOD });
    await text(c);
    expect(c.deleteMessage).toHaveBeenCalledOnce();
    expect(c.sent.map((s) => s.text)).toEqual([login.OVER_TEXT]);
    expect(noteFounderText).not.toHaveBeenCalled();
    expect(JSON.stringify(logged)).not.toContain("AAAA");
    expect(JSON.stringify(logged)).not.toContain("Unhandled text");
    const failed = mkctx({ text: GOOD, deleteFails: true });
    await text(failed);
    expect(failed.sent[0]!.text).toContain(login.DELETE_FAILED_TEXT);
  });

  it("the helper dying mid-code, or going silent, ends in the not-answering line", async () => {
    codeReply = (_r, c) => c.sock.end();
    await run("login", mkctx({ text: "/login main" }));
    const dead = mkctx({ text: GOOD });
    await text(dead);
    expect(dead.sent.at(-1)!.text).toBe(login.failureText("not_answering"));

    codeReply = () => undefined;
    await run("login", mkctx({ text: "/login main" }));
    const t = Date.now();
    const silent = mkctx({ text: GOOD });
    await text(silent);
    expect(silent.sent.at(-1)!.text).toBe(login.failureText("not_answering"));
    expect(Date.now() - t).toBeLessThan(2000);
  });
});

describe("the helper is not there", () => {
  it("answers 'not answering' for the list and for a direct /login, never hangs", async () => {
    await helper.stop();
    process.env["CLAUDE_LOGIN_SOCKET"] = "/tmp/definitely-missing-cl.sock";
    for (const t of ["/login", "/login main"]) {
      const c = mkctx({ text: t });
      await run("login", c);
      expect(c.sent.map((s) => s.text)).toEqual([login.failureText("not_answering")]);
    }
    helper = await startFakeHelper(() => undefined);
  });

  it("a silent helper gives the same line within the timeout", async () => {
    await helper.stop();
    helper = await startFakeHelper(() => undefined);
    process.env["CLAUDE_LOGIN_SOCKET"] = helper.path;
    const c = mkctx({ text: "/login main" });
    await run("login", c);
    expect(c.sent.map((s) => s.text)).toEqual([login.failureText("not_answering")]);
  });
});

describe("attempts", () => {
  it("a second /login closes the first", async () => {
    await run("login", mkctx({ text: "/login main" }));
    await run("login", mkctx({ text: "/login alt" }));
    await tick();
    expect(helper.conns).toHaveLength(2);
    expect(helper.conns[0]!.closed).toBe(true);
    expect(helper.conns[1]!.closed).toBe(false);
  });

  it("is closed when the bot stops", async () => {
    await run("login", mkctx({ text: "/login main" }));
    login.closeLoginAttempt();
    await tick();
    expect(helper.conns[0]!.closed).toBe(true);
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../../../src/jobs/bot.ts", import.meta.url), "utf8");
    expect(src.slice(src.indexOf("export async function stopJobsBot"))).toContain("closeLoginAttempt()");
  });
});

describe("other text is not taken as a code", () => {
  it("normal text, a long sentence, a /command and a short token go on to the old handler while an attempt is open", async () => {
    await run("login", mkctx({ text: "/login main" }));
    for (const t of ["idea: show the salary range on /fresh", "hello", `/${"a".repeat(30)}`, "x".repeat(19)]) {
      const c = mkctx({ text: t });
      await text(c);
      expect(c.deleteMessage).not.toHaveBeenCalled();
      expect(helper.conns).toHaveLength(1);
      expect(c.sent[0]!.text).not.toMatch(/Signing in|sign-in/);
    }
    expect(noteFounderText).toHaveBeenCalledTimes(4); // all four reached the old handler, as before
    // and the attempt is still open for the real code
    const c = mkctx({ text: GOOD });
    await text(c);
    expect(c.sent.at(-1)!.text).toMatch(/^Signed in/);
  });

  it("with no attempt open, a long plain token and a job text are left alone", async () => {
    for (const t of ["x".repeat(40), "idea: more"]) {
      const c = mkctx({ text: t });
      await text(c);
      expect(c.deleteMessage).not.toHaveBeenCalled();
    }
  });

  it("job commands are still registered ahead of the text handler", () => {
    for (const n of ["fresh", "jobs", "draft", "today", "login"]) expect(commands.has(n)).toBe(true);
  });
});

describe("nothing secret is logged or shown loud", () => {
  it("a whole flow sends every message quiet and logs no code, link or email", async () => {
    await run("login", mkctx({ text: "/login" }));
    const start = mkctx({ text: "/login alt" });
    await run("login", start);
    const c = mkctx({ text: GOOD });
    await text(c);
    codeReply = (_r, cc) => cc.send({ event: "failed", reason: "wrong_account" });
    const again = mkctx({ text: "/login main" });
    await run("login", again);
    await text(mkctx({ text: GOOD, deleteFails: true }));
    await text(mkctx({ text: GOOD })); // late
    for (const s of [...start.sent, ...c.sent, ...again.sent]) expect(s.quiet).toBe(true);
    const all = JSON.stringify(logged);
    for (const secret of [GOOD, "AAAAAAAAAA", LINK.url, "oauth/authorize", EMAIL, "example.test"]) expect(all).not.toContain(secret);
    expect(logged.length).toBeGreaterThan(0); // it does log the profile and the reason
    expect(noteFounderText).not.toHaveBeenCalled();
  });
});

describe("pure helpers", () => {
  it("formats dates in Asia/Kolkata", () => {
    expect(login.formatLoginDate("2026-12-23T10:00:00Z")).toBe("23 Dec");
    expect(login.formatLoginDate("2026-12-22T20:00:00Z")).toBe("23 Dec");
    expect(login.formatLoginDate("2026-09-05T00:00:00Z")).toBe("5 Sep");
    expect(login.formatLoginDate("nope")).toBeNull();
    expect(login.formatLoginDate(null)).toBeNull();
  });

  it("detects codes", () => {
    expect(login.isCodeToken(GOOD)).toBe(true);
    expect(login.isCodeToken("short")).toBe(false);
    expect(login.isCodeToken("https://jobs.example.test/role/12345#apply")).toBe(false);
    expect(login.isCodeToken("two words that are long enough")).toBe(false);
    expect(login.isCodeToken(`/${"a".repeat(25)}`)).toBe(false);
    expect(login.looksLikeCode(GOOD)).toBe(true);
    expect(login.looksLikeCode("a#b")).toBe(false);
    expect(login.looksLikeCode("A".repeat(40))).toBe(false);
  });

  it("validates the link host", () => {
    expect(login.isTrustedLoginUrl("https://claude.ai/oauth/authorize?x=1")).toBe(true);
    expect(login.isTrustedLoginUrl("https://claude.com/cai/oauth/authorize")).toBe(true);
    expect(login.isTrustedLoginUrl("https://console.anthropic.com/oauth")).toBe(true);
    expect(login.isTrustedLoginUrl("https://accounts.google.com/o/oauth2/auth?client_id=1")).toBe(true);
    expect(login.isTrustedLoginUrl("https://accounts.google.com/ServiceLogin")).toBe(false);
    expect(login.isTrustedLoginUrl("https://anthropic.com/x")).toBe(false);
    expect(login.isTrustedLoginUrl("https://claude.ai@evil.test/")).toBe(false);
    expect(login.isTrustedLoginUrl("not a url")).toBe(false);
  });
});
