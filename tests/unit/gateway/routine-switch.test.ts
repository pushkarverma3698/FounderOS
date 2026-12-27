/**
 * /routines and /focus end to end through the jobs bot's own handlers, against a real node:net switch on a temp socket
 * and a fake Telegram context. The point: only his DM switches anything, every switch carries who asked, all-off
 * needs its confirm tap, and a dead switch says so instead of hanging.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startFakeHelper, type Conn, type FakeHelper } from "../../helpers/login-helper-server.js";

vi.mock("../../../src/infra/screen-log.js", () => ({
  screenQuiet: async <T>(fn: () => Promise<T>): Promise<T> => fn(),
  noteFounderText: vi.fn(async () => true),
  installScreenCapture: vi.fn(),
}));

const { registerJobsHandlers } = await import("../../../src/jobs/bot.js");
const { buildChatAccessConfig } = await import("../../../src/gateway/chat-access.js");
const rs = await import("../../../src/gateway/routine-switch.js");

type Handler = (ctx: unknown) => Promise<void>;
const OWNER = 6_000_001;
const OTHER = 6_000_002;
const GROUP = -5_000_001;
const handlers = new Map<string, Handler>();
const commands = new Map<string, Handler>();
const bot = { use: vi.fn(), command: vi.fn((n: string, h: Handler) => commands.set(n, h)), on: vi.fn((e: string, h: Handler) => handlers.set(e, h)), catch: vi.fn() };
registerJobsHandlers(bot as never, buildChatAccessConfig({ primaryChatId: String(OWNER), allowedChatIds: String(GROUP), ownerUserId: String(OWNER) }));

interface Sent {
  text: string;
  opts: Record<string, unknown>;
}
function mkctx(o: { chat?: { id: number; type: string }; from?: number; match?: string; data?: string } = {}) {
  const sent: Sent[] = [];
  const toasts: (string | undefined)[] = [];
  const value = {
    chat: o.chat ?? { id: OWNER, type: "private" },
    from: { id: o.from ?? OWNER },
    me: { id: 9, username: "jobs_bot" },
    match: o.match ?? "",
    callbackQuery: o.data === undefined ? undefined : { data: o.data },
    reply: vi.fn(async (text: string, opts: Record<string, unknown> = {}) => {
      sent.push({ text, opts });
      return { message_id: 1 };
    }),
    answerCallbackQuery: vi.fn(async (a?: { text?: string }) => void toasts.push(a?.text)),
  };
  return { value, sent, toasts };
}

const LIST = {
  ok: true,
  event: "list",
  switch: { off: null, focus: null, paused: [] },
  routines: [
    { name: "founderos-jobs", state: "on", dispatch: true, next: null, running: true, last: { result: "merged", end: "2026-12-17T05:00:00Z" }, ready: 3 },
    { name: "oplify-api", state: "paused", dispatch: false, next: "2026-12-17T09:30:00Z", running: false, last: null, ready: 0 },
    { name: "bogus", state: "exploded" },
  ],
};
let helper: FakeHelper;
const reqs: Record<string, unknown>[] = [];
let answer: (req: Record<string, unknown>) => object | null;

beforeEach(async () => {
  reqs.length = 0;
  answer = (req) => (req["op"] === "list" ? LIST : { ok: true, event: "changed", changed: [["oplify-api", "on", "paused"]], switch: { off: null, focus: null } });
  helper = await startFakeHelper((req: Record<string, unknown>, c: Conn) => {
    reqs.push(req);
    const a = answer(req);
    if (a) c.send(a);
  });
  rs.setRoutineSwitchDepsForTest({ client: { socketPath: helper.path, replyTimeoutMs: 300 }, now: () => new Date("2026-12-17T06:00:00Z") });
});
afterEach(async () => {
  rs.setRoutineSwitchDepsForTest();
  await helper.stop();
});

const cmd = async (name: string, o: Parameters<typeof mkctx>[0] = {}) => {
  const c = mkctx(o);
  await commands.get(name)!(c.value);
  return c;
};
const tap = async (data: string, o: Parameters<typeof mkctx>[0] = {}) => {
  const c = mkctx({ ...o, data });
  await handlers.get("callback_query:data")!(c.value);
  return c;
};

describe("/routines", () => {
  it("lists every routine in one message with buttons, dropping a row it cannot read", async () => {
    const c = await cmd("routines");
    expect(reqs).toEqual([{ op: "list" }]);
    expect(c.sent).toHaveLength(1);
    expect(c.sent[0]!.text).toContain("<b>founderos-jobs</b>: on · running now · starts when work is ready · last merged 10:30 · 3 ready");
    expect(c.sent[0]!.text).toContain("<b>oplify-api</b>: paused · next 15:00 · no runs yet · 0 ready");
    expect(c.sent[0]!.text).not.toContain("bogus");
    const kb = (c.sent[0]!.opts["reply_markup"] as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard;
    expect(kb.map((r) => r.map((b) => b.callback_data))).toEqual([["rs:p:founderos-jobs", "rs:f:founderos-jobs"], ["rs:r:oplify-api", "rs:f:oplify-api"], ["rs:off?"]]);
  });

  it("refuses anyone but him in his DM, and changes nothing", async () => {
    for (const o of [{ from: OTHER, chat: { id: OTHER, type: "private" } }, { chat: { id: GROUP, type: "group" } }]) {
      const c = await cmd("routines", { ...o, match: "off" });
      expect(c.sent[0]!.text).toBe(rs.REFUSED_TEXT);
      const t = await tap("rs:off!", o);
      expect(t.toasts[0]).toContain("Only the founder");
    }
    expect(reqs).toEqual([]);
  });

  it("off asks first; only the confirm tap switches, with who asked", async () => {
    const c = await cmd("routines", { match: "off" });
    expect(reqs).toEqual([]);
    expect((c.sent[0]!.opts["reply_markup"] as { inline_keyboard: { callback_data: string }[][] }).inline_keyboard[0]!.map((b) => b.callback_data)).toEqual(["rs:off!", "rs:x"]);
    await tap("rs:x");
    expect(reqs).toEqual([]);
    const t = await tap("rs:off!");
    expect(reqs).toEqual([{ op: "off", by: `telegram:${OWNER}` }]);
    expect(t.sent[0]!.text).toContain("Every routine is off.");
  });

  it("on switches straight away", async () => {
    await cmd("routines", { match: "on" });
    expect(reqs).toEqual([{ op: "on", by: `telegram:${OWNER}` }]);
  });

  it("a dead switch says so and does not hang", async () => {
    answer = () => null;
    const c = await cmd("routines");
    expect(c.sent[0]!.text).toContain("not answering");
    await helper.stop();
    rs.setRoutineSwitchDepsForTest({ client: { socketPath: "/nonexistent/x.sock", connectTimeoutMs: 200 } });
    const d = await cmd("routines", { match: "on" });
    expect(d.sent[0]!.text).toContain("Nothing was changed");
    helper = await startFakeHelper(() => undefined);
  });
});

describe("/focus", () => {
  it("focuses with the default 8h and says until when", async () => {
    answer = () => ({ ok: true, event: "changed", changed: [["agent-setup", "on", "focus-paused"]], switch: { off: null, focus: null }, routines: ["founderos-jobs"], until: "2026-12-17T14:00:00Z" });
    const c = await cmd("focus", { match: "founderos" });
    expect(reqs).toEqual([{ op: "focus", target: "founderos", for: "8h", by: `telegram:${OWNER}` }]);
    expect(c.sent[0]!.text).toContain("Focus on founderos-jobs until 19:30 IST");
    expect(c.sent[0]!.text).toContain("paused by focus 1: agent-setup");
  });
  it("off ends it; an unknown target names itself", async () => {
    await cmd("focus", { match: "off" });
    expect(reqs).toEqual([{ op: "unfocus", by: `telegram:${OWNER}` }]);
    answer = () => ({ ok: false, event: "failed", reason: "unknown_target" });
    const c = await cmd("focus", { match: "nowhere 2h" });
    expect(c.sent[0]!.text).toBe('No routine or repo called "nowhere". /routines shows the names.');
  });
  it("bad arguments get the usage and send nothing", async () => {
    const c = await cmd("focus", { match: "8h" });
    expect(c.sent[0]!.text).toContain("/focus off ends it");
    expect(reqs).toEqual([]);
  });
});

describe("buttons", () => {
  it("Pause, Resume and Focus send their request", async () => {
    await tap("rs:p:oplify-api");
    await tap("rs:r:oplify-api");
    await tap("rs:f:founderos-jobs");
    expect(reqs).toEqual([
      { op: "pause", name: "oplify-api", by: `telegram:${OWNER}` },
      { op: "resume", name: "oplify-api", by: `telegram:${OWNER}` },
      { op: "focus", target: "founderos-jobs", for: "8h", by: `telegram:${OWNER}` },
    ]);
  });
  it("a stale button changes nothing; another prefix is not ours", async () => {
    const t = await tap("rs:p:../etc");
    expect(t.toasts[0]).toContain("out of date");
    expect(reqs).toEqual([]);
    expect(await rs.handleRoutineSwitchCallback(mkctx({ data: "gh:login" }).value as never, String(OWNER))).toBe(false);
  });
});
