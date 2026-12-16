/**
 * /github, end to end through the jobs bot's own handlers, against a real node:net helper on a temp
 * socket, a fake in-process probe and a fake Telegram context. The point: the right line per account,
 * the code reaches him quiet and never a log, one attempt at a time, and a dead helper never hangs.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startFakeHelper, type Conn, type FakeHelper } from "../../helpers/login-helper-server.js";
import type { GithubAccount } from "../../../src/infra/github-probe.js";

const logged: unknown[][] = [];
const spy = (...a: unknown[]): void => void logged.push(a);
vi.mock("../../../src/infra/logger.js", () => {
  const l = { info: spy, warn: spy, error: spy, debug: spy };
  return { logger: { child: () => l }, childLogger: () => l };
});
let quietDepth = 0;
vi.mock("../../../src/infra/screen-log.js", () => ({
  screenQuiet: async <T>(fn: () => Promise<T>): Promise<T> => {
    quietDepth += 1;
    try {
      return await fn();
    } finally {
      quietDepth -= 1;
    }
  },
  noteFounderText: vi.fn(async () => true),
  installScreenCapture: vi.fn(),
}));

const { registerJobsHandlers } = await import("../../../src/jobs/bot.js");
const { buildChatAccessConfig } = await import("../../../src/gateway/chat-access.js");
const gh = await import("../../../src/gateway/github-login.js");

type Handler = (ctx: unknown) => Promise<void>;
const OWNER = 6_000_001;
const OTHER = 6_000_002;
const GROUP = -5_000_001;
const CODE = "ABCD-1234";
const LOGIN = "pushkarverma3698";

const handlers = new Map<string, Handler>();
const commands = new Map<string, Handler>();
const bot = { use: vi.fn(), command: vi.fn((n: string, h: Handler) => commands.set(n, h)), on: vi.fn((e: string, h: Handler) => handlers.set(e, h)), catch: vi.fn() };
registerJobsHandlers(bot as never, buildChatAccessConfig({ primaryChatId: String(OWNER), allowedChatIds: String(GROUP), ownerUserId: String(OWNER) }));

interface Sent {
  text: string;
  opts: Record<string, unknown>;
  quiet: boolean;
}
function mkctx(o: { chat?: { id: number; type: string }; from?: number; data?: string } = {}) {
  const sent: Sent[] = [];
  const toasts: string[] = [];
  const value = {
    chat: o.chat ?? { id: OWNER, type: "private" },
    from: { id: o.from ?? OWNER },
    me: { id: 9, username: "jobs_bot" },
    message: o.data === undefined ? { text: "/github", message_id: 55 } : undefined,
    callbackQuery: o.data === undefined ? undefined : { data: o.data },
    reply: vi.fn(async (text: string, opts: Record<string, unknown> = {}) => {
      sent.push({ text, opts, quiet: quietDepth > 0 });
      return { message_id: 1 };
    }),
    answerCallbackQuery: vi.fn(async (a: { text: string }) => void toasts.push(a.text)),
  };
  return { value, sent, toasts };
}

const acct = (account: string, push: GithubAccount["push"], login: string | null = LOGIN): GithubAccount => ({ account, login, tokenOk: login !== null, push });
let helper: FakeHelper;
let routine: GithubAccount;
let botAccount: GithubAccount;
let onLogin: (c: Conn) => void;
const probe = vi.fn(async (_a: string) => botAccount);

beforeEach(async () => {
  logged.length = 0;
  probe.mockClear();
  routine = acct("claude-agent", "ok");
  botAccount = acct("founderos", "ok");
  onLogin = (c) => {
    c.send({ event: "code", userCode: CODE, url: "https://github.com/login/device", expiresInSec: 900 });
    setTimeout(() => c.send({ event: "done", login: LOGIN, push: "ok" }), 20);
  };
  helper = await startFakeHelper((req, c) => {
    if (req["op"] === "status") c.send({ event: "status", accounts: [routine] });
    else onLogin(c);
  });
  gh.setGithubLoginDepsForTest({ client: { socketPath: helper.path, connectTimeoutMs: 300, replyTimeoutMs: 400, finalSlackMs: 300 }, probe });
});
afterEach(async () => {
  gh.closeGithubLoginAttempt();
  gh.setGithubLoginDepsForTest();
  await helper.stop();
});

const run = (c: ReturnType<typeof mkctx>) => commands.get("github")!(c.value);
const tap = (c: ReturnType<typeof mkctx>) => handlers.get("callback_query:data")!(c.value);
const tick = (ms = 80) => new Promise((r) => setTimeout(r, ms));
const buttons = (s: Sent) => JSON.stringify(s.opts["reply_markup"] ?? null);

describe("/github status", () => {
  it("both accounts fine: one line each, and a Sign in again button", async () => {
    const c = mkctx();
    await run(c);
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]!.text).toBe(`claude-agent: ${LOGIN}, pushes OK\nfounderos: ${LOGIN}, pushes OK`);
    expect(buttons(c.sent[0]!)).toContain('"text":"Sign in again","callback_data":"gh:login"');
    expect(probe).toHaveBeenCalledWith("founderos");
  });

  it("an unverified email names the exact fix", async () => {
    routine = acct("claude-agent", "email_unverified");
    const c = mkctx();
    await run(c);
    expect(c.sent[0]!.text.split("\n")[0]).toBe(
      "claude-agent: GitHub refuses pushes: the account email is not verified. Open github.com/settings/emails, tap Resend, then the link in Gmail.",
    );
  });

  it("no token: not signed in, with the Sign in claude-agent button", async () => {
    routine = acct("claude-agent", "no_token", null);
    botAccount = acct("founderos", "no_token", null);
    const c = mkctx();
    await run(c);
    expect(c.sent[0]!.text).toBe("claude-agent: not signed in\nfounderos: not signed in");
    expect(buttons(c.sent[0]!)).toContain('"text":"Sign in claude-agent"');
  });

  it("GitHub not answering is not read as signed out, and a crashed in-process check still answers", async () => {
    botAccount = acct("founderos", "error", null);
    const c = mkctx();
    await run(c);
    expect(c.sent[0]!.text.split("\n")[1]).toBe("founderos: the check got no answer from GitHub. Send /github again in a minute.");
    gh.setGithubLoginDepsForTest({ client: { socketPath: helper.path, connectTimeoutMs: 300, replyTimeoutMs: 400 }, probe: async () => Promise.reject(new Error("ENOSPC")) });
    const d = mkctx();
    await run(d);
    expect(d.sent[0]!.text).toBe(`claude-agent: ${LOGIN}, pushes OK\nfounderos: the check got no answer from GitHub. Send /github again in a minute.`);
  });

  it("a missing helper still shows the founderos line, says the helper is not answering, and offers no button", async () => {
    gh.setGithubLoginDepsForTest({ client: { socketPath: "/tmp/definitely-missing-gh.sock", connectTimeoutMs: 300, replyTimeoutMs: 300 }, probe });
    const c = mkctx();
    await run(c);
    expect(c.sent[0]!.text).toBe(`founderos: ${LOGIN}, pushes OK\n\n${gh.NOT_ANSWERING_TEXT}`);
    expect(c.sent[0]!.text).toContain("The server's GitHub sign-in helper is not answering");
    expect(c.sent[0]!.opts["reply_markup"]).toBeUndefined();
  });

  it("a silent helper gives the same answer within the timeout, not a hang", async () => {
    await helper.stop();
    helper = await startFakeHelper(() => undefined);
    gh.setGithubLoginDepsForTest({ client: { socketPath: helper.path, connectTimeoutMs: 300, replyTimeoutMs: 300 }, probe });
    const t = Date.now();
    const c = mkctx();
    await run(c);
    expect(Date.now() - t).toBeLessThan(1500);
    expect(c.sent[0]!.text).toContain(gh.NOT_ANSWERING_TEXT);
  });
});

describe("who may use it", () => {
  it("refuses /github in a group and from someone else, without touching the helper or the probe", async () => {
    for (const c of [mkctx({ chat: { id: GROUP, type: "group" } }), mkctx({ from: OTHER, chat: { id: OTHER, type: "private" } })]) {
      await run(c);
      expect(c.sent.map((s) => s.text)).toEqual([gh.REFUSED_TEXT]);
    }
    expect(helper.conns).toHaveLength(0);
    expect(probe).not.toHaveBeenCalled();
  });

  it("refuses the sign-in button from someone else", async () => {
    const c = mkctx({ from: OTHER, chat: { id: GROUP, type: "group" }, data: "gh:login" });
    await tap(c);
    expect(c.toasts[0]).toMatch(/Only the founder/);
    expect(helper.conns).toHaveLength(0);
  });
});

describe("signing in", () => {
  it("the button sends the code in monospace with the device-page button, then the verdict", async () => {
    const c = mkctx({ data: "gh:login" });
    await tap(c);
    expect(c.toasts).toEqual(["Starting…"]);
    const m = c.sent[0]!;
    expect(m.text).toContain(`<code>${CODE}</code>`);
    expect(m.text).toContain("Enter the code within 15 minutes");
    expect(buttons(m)).toContain('"url":"https://github.com/login/device"');
    await tick();
    expect(c.sent.map((s) => s.text).at(-1)).toBe(`Signed in as ${LOGIN}. Pushes OK.`);
    expect(helper.conns[0]!.closed).toBe(true);
  });

  it("signed in but the email is unverified: says so with the fix", async () => {
    onLogin = (c) => {
      c.send({ event: "code", userCode: CODE, expiresInSec: 900 });
      c.send({ event: "done", login: LOGIN, push: "email_unverified" });
    };
    const c = mkctx({ data: "gh:login" });
    await tap(c);
    await tick();
    expect(c.sent.at(-1)!.text).toMatch(/^Signed in as pushkarverma3698\. GitHub refuses pushes: the account email is not verified/);
  });

  it.each(["bad_request", "busy", "unavailable", "expired", "denied", "wrong_account", "not_saved"] as const)("a failed %s ends in its own plain sentence", async (reason) => {
    onLogin = (c) => {
      c.send({ event: "code", userCode: CODE, expiresInSec: 900 });
      c.send({ event: "failed", reason });
    };
    const c = mkctx({ data: "gh:login" });
    await tap(c);
    await tick();
    expect(c.sent.at(-1)!.text).toBe(gh.failureText(reason));
  });

  it("every failure reason has its own wording that says what to do", () => {
    const reasons = ["bad_request", "busy", "unavailable", "expired", "denied", "wrong_account", "not_saved", "not_answering"] as const;
    const texts = reasons.map((r) => gh.failureText(r));
    expect(new Set(texts).size).toBe(reasons.length);
    for (const t of texts) expect(t).toMatch(/\/github/);
  });

  it("a failure before the code is said at once", async () => {
    onLogin = (c) => c.send({ event: "failed", reason: "busy" });
    const c = mkctx({ data: "gh:login" });
    await tap(c);
    expect(c.sent.map((s) => s.text)).toEqual([gh.failureText("busy")]);
  });

  it("a missing helper answers 'not answering' to the button, never hangs", async () => {
    gh.setGithubLoginDepsForTest({ client: { socketPath: "/tmp/definitely-missing-gh.sock", connectTimeoutMs: 300, replyTimeoutMs: 300 }, probe });
    const c = mkctx({ data: "gh:login" });
    await tap(c);
    expect(c.sent.map((s) => s.text)).toEqual([gh.NOT_ANSWERING_TEXT]);
  });

  it("a second sign-in closes the first, and the first says nothing more", async () => {
    onLogin = (c) => c.send({ event: "code", userCode: CODE, expiresInSec: 900 });
    const first = mkctx({ data: "gh:login" });
    await tap(first);
    const second = mkctx({ data: "gh:login" });
    await tap(second);
    await tick();
    expect(helper.conns).toHaveLength(2);
    expect(helper.conns[0]!.closed).toBe(true);
    expect(helper.conns[1]!.closed).toBe(false);
    expect(first.sent).toHaveLength(1);
  });

  it("is closed when the bot stops", async () => {
    onLogin = (c) => c.send({ event: "code", userCode: CODE, expiresInSec: 900 });
    await tap(mkctx({ data: "gh:login" }));
    gh.closeGithubLoginAttempt();
    await tick();
    expect(helper.conns[0]!.closed).toBe(true);
    const { readFileSync } = await import("node:fs");
    const src = readFileSync(new URL("../../../src/jobs/bot.ts", import.meta.url), "utf8");
    expect(src.slice(src.indexOf("export async function stopJobsBot"))).toContain("closeGithubLoginAttempt()");
  });
});

describe("nothing secret is logged or shown loud", () => {
  it("a whole flow sends every message quiet and never logs the code", async () => {
    const status = mkctx();
    await run(status);
    const c = mkctx({ data: "gh:login" });
    await tap(c);
    await tick();
    for (const s of [...status.sent, ...c.sent]) expect(s.quiet).toBe(true);
    const all = JSON.stringify(logged);
    expect(all).not.toContain(CODE);
    expect(all).not.toContain("ABCD");
    expect(logged.length).toBeGreaterThan(0); // it does log the account and the event
  });

  it("/github is registered, has no wife_ twin, and leaves other buttons to their handlers", async () => {
    expect(commands.has("github")).toBe(true);
    expect(commands.has("wife_github")).toBe(false);
    expect(await gh.handleGithubCallback({ callbackQuery: { data: "jh:x" } } as never, String(OWNER))).toBe(false);
  });
});
