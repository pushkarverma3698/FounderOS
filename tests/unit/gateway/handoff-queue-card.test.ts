/**
 * T-37: the hand-off card behind HANDOFF_QUEUE_ENABLED. Flag off = today's message, byte for byte, and no post.
 * Flag on = one decision posted and no Telegram message; a failed post falls back to today's message.
 * Message counts per hand-off: off 1 chat message / 0 posts; on 0 / 1; on + app down 1 / 1 attempt.
 */

import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/infra/logger.js", () => ({
  logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const { sendPrepFailure } = await import("../../../src/gateway/apply-handoff-card.js");
const { newSession } = await import("../../../src/gateway/apply-session.js");
const { buildHandoffDecision } = await import("../../../src/gateway/apply-handoff-queue.js");

const ROW = "11111111-2222-4333-8444-555555555555";
const KEYS = ["FOUNDEROS_DATA_ROOT", "APPLY_LINK_SECRET", "APPLY_LINK_BASE_URL", "HANDOFF_QUEUE_ENABLED", "FOUNDEROS_APP_URL", "FOUNDEROS_APP_TOKEN", "FOUNDEROS_APP_CALLBACK_SECRET"];
let tmp: string;
let saved: Record<string, string | undefined>;

const session = () =>
  newSession({ rowId: ROW, chatId: "888", profileId: "pushkar-nl-tech", candidateName: "Ada", company: "Acme", title: "Support Engineer", targetUrl: "https://jobs.example.test/1", resumePdfPath: "/tmp/none.pdf" });
const reason = "Workday requires per-company account creation, see https://jobs.example.test/very/long/path";

async function sentFor(): Promise<string[]> {
  const sent: string[] = [];
  await sendPrepFailure({ text: async (html: string, kb?: { inline_keyboard: { text: string }[][] }) => void sent.push(JSON.stringify([html, kb?.inline_keyboard.flat().map((b) => b.text)])) } as never, session(), reason, null);
  return sent;
}

describe("hand-off queue flag", () => {
  beforeEach(async () => {
    saved = Object.fromEntries(KEYS.map((k) => [k, process.env[k]]));
    tmp = await fs.mkdtemp(path.join(os.tmpdir(), "founderos-handoff-queue-"));
    process.env["FOUNDEROS_DATA_ROOT"] = tmp;
    process.env["APPLY_LINK_SECRET"] = "s3cret-for-tests-0123456789abcdef";
    process.env["APPLY_LINK_BASE_URL"] = "https://apply.example.test";
    delete process.env["HANDOFF_QUEUE_ENABLED"];
    process.env["FOUNDEROS_APP_URL"] = "https://app.example.test";
    process.env["FOUNDEROS_APP_TOKEN"] = "tok-not-real";
    process.env["FOUNDEROS_APP_CALLBACK_SECRET"] = "c".repeat(40);
  });
  afterEach(async () => {
    vi.unstubAllGlobals();
    for (const k of KEYS) saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k]);
    await fs.rm(tmp, { recursive: true, force: true });
  });

  it("flag off: today's one message, no HTTP call", async () => {
    const fetchMock = vi.fn();
    vi.stubGlobal("fetch", fetchMock);
    const sent = await sentFor();
    expect(sent).toHaveLength(1);
    expect(sent[0]).toContain("Form preparation failed for Acme: Workday requires");
    expect(sent[0]).toContain("Copy answers");
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("flag on: one decision posted with the contract shape, no Telegram message", async () => {
    process.env["HANDOFF_QUEUE_ENABLED"] = "1";
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    expect(await sentFor()).toHaveLength(0);
    expect(fetchMock).toHaveBeenCalledTimes(1);
    const [u, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(u).toBe("https://app.example.test/decisions");
    expect((init.headers as Record<string, string>)["authorization"]).toBe("Bearer tok-not-real");
    const b = JSON.parse(init.body as string);
    expect(b).toMatchObject({ source: "jobhunt", external_id: ROW, options: ["Copy answers", "Skip"], default_option: "Skip", risk_class: "send" });
    expect(b.title).toBe("Acme: Support Engineer");
    expect(b.reason).not.toMatch(/https?:/);
  });

  it("flag on but the app is down or misconfigured: today's message is still sent", async () => {
    process.env["HANDOFF_QUEUE_ENABLED"] = "1";
    vi.stubGlobal("fetch", vi.fn(async () => new Response("no", { status: 502 })));
    expect(await sentFor()).toHaveLength(1);
    vi.stubGlobal("fetch", vi.fn(async () => { throw new Error("down"); }));
    expect(await sentFor()).toHaveLength(1);
    delete process.env["FOUNDEROS_APP_TOKEN"];
    expect(await sentFor()).toHaveLength(1);
  });

  it("flag on but no valid callback secret: nothing posted, today's message sent (answers would 404) (T-39)", async () => {
    process.env["HANDOFF_QUEUE_ENABLED"] = "1";
    const fetchMock = vi.fn(async () => new Response("{}", { status: 201 }));
    vi.stubGlobal("fetch", fetchMock);
    delete process.env["FOUNDEROS_APP_CALLBACK_SECRET"];
    expect(await sentFor()).toHaveLength(1);
    process.env["FOUNDEROS_APP_CALLBACK_SECRET"] = "too-short";
    expect(await sentFor()).toHaveLength(1);
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it("limits: title 60, reason 200", () => {
    const d = buildHandoffDecision({ rowId: ROW, company: "C".repeat(80), title: "T" }, "r ".repeat(200), 0);
    expect(d.title.length).toBeLessThanOrEqual(60);
    expect(d.reason.length).toBeLessThanOrEqual(200);
  });
});
