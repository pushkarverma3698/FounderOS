/**
 * T-37 contract test: the founderos-app callback receiver. No network beyond a loopback socket, no database.
 * Contract: founderos-app docs/callbacks.md. Proves: signature scheme matches an independent HMAC; tampered body,
 * stale timestamp, wrong secret, bad headers reject (401, no action); a repeat delivery id acts once; a stale row
 * answers 410; a failed action releases the claim; flag off or no secret is a 404.
 */

import { createHmac } from "node:crypto";
import { createServer, request, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/infra/logger.js", () => ({
  logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const { signCallback, verifyCallback } = await import("../../../src/gateway/handoff-callback-verify.js");
const { handleHandoffCallback, isCallbackPath, CALLBACK_PATH } = await import("../../../src/gateway/handoff-callback-routes.js");
const { actOnAnswer } = await import("../../../src/gateway/handoff-callback-act.js");

const SECRET = "x".repeat(40);
const ROW = "11111111-2222-4333-8444-555555555555";
const NOW = 1_764_580_000_000;
const ts = String(NOW / 1000);
const DELIVERY = `decision:abc:action`;
const body = (over: Record<string, unknown> = {}): string =>
  JSON.stringify({ event: "decision.answered", delivery_id: DELIVERY, decision_id: "abc", source: "jobhunt", external_id: ROW, answer: "Copy answers", ...over });
const independent = (secret: string, t: string, id: string, raw: string): string => `v1=${createHmac("sha256", secret).update(`${t}.${id}.${raw}`).digest("hex")}`;

describe("signature (contract)", () => {
  const raw = body();
  const headers = { timestamp: ts, deliveryId: DELIVERY, signature: independent(SECRET, ts, DELIVERY, raw) };
  it("matches an independent HMAC and verifies", () => {
    expect(signCallback(SECRET, ts, DELIVERY, raw)).toBe(headers.signature);
    expect(verifyCallback(SECRET, headers, raw, NOW)).toBe(true);
  });
  it("rejects a tampered body, a wrong secret, a stale and a future timestamp, a swapped delivery id, bad shapes", () => {
    expect(verifyCallback(SECRET, headers, raw.replace("Copy answers", "Skip"), NOW)).toBe(false);
    expect(verifyCallback("y".repeat(40), headers, raw, NOW)).toBe(false);
    expect(verifyCallback(SECRET, headers, raw, NOW + 301_000)).toBe(false);
    expect(verifyCallback(SECRET, headers, raw, NOW - 301_000)).toBe(false);
    expect(verifyCallback(SECRET, headers, raw, NOW + 299_000)).toBe(true);
    expect(verifyCallback(SECRET, { ...headers, deliveryId: "decision:other:action" }, raw, NOW)).toBe(false);
    expect(verifyCallback(SECRET, { ...headers, signature: "v1=abc" }, raw, NOW)).toBe(false);
    expect(verifyCallback(SECRET, { ...headers, signature: undefined }, raw, NOW)).toBe(false);
    expect(verifyCallback(SECRET, { ...headers, timestamp: "12x" }, raw, NOW)).toBe(false);
  });
});

describe("receiver", () => {
  let server: Server;
  let url: string;
  const claimed = new Set<string>();
  const act = vi.fn<(rowId: string, answer: string) => Promise<"done" | "stale" | "failed">>();
  const release = vi.fn(async (id: string) => void claimed.delete(id));
  let secret: string | null;

  beforeEach(async () => {
    claimed.clear();
    act.mockReset().mockResolvedValue("done");
    release.mockClear();
    secret = SECRET;
    process.env["HANDOFF_QUEUE_ENABLED"] = "1";
    server = createServer((req, res) => {
      void handleHandoffCallback(req, res, {
        now: () => NOW, secret: () => secret, act, release,
        claim: async (id) => (claimed.has(id) ? false : (claimed.add(id), true)),
      });
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}${CALLBACK_PATH}`;
  });
  afterEach(async () => {
    delete process.env["HANDOFF_QUEUE_ENABLED"];
    await new Promise((r) => server.close(r));
  });

  const post = (raw: string, over: Record<string, string> = {}, method = "POST"): Promise<number> =>
    new Promise((resolve, reject) => {
      const headers = { "x-founderos-timestamp": ts, "x-founderos-delivery": DELIVERY, "x-founderos-signature": independent(SECRET, ts, DELIVERY, raw), ...over };
      const req = request(url, { method, headers }, (res) => { res.resume(); res.on("end", () => resolve(res.statusCode ?? 0)); });
      req.on("error", reject);
      req.end(method === "POST" ? raw : undefined);
    });

  it("acts on a good delivery", async () => {
    expect(await post(body())).toBe(200);
    expect(act.mock.calls).toEqual([[ROW, "Copy answers"]]);
  });
  it("rejects tampered body, wrong secret and stale time with 401 and no action", async () => {
    const raw = body();
    expect(await post(body({ answer: "Skip" }), { "x-founderos-signature": independent(SECRET, ts, DELIVERY, raw) })).toBe(401);
    expect(await post(raw, { "x-founderos-signature": independent("z".repeat(40), ts, DELIVERY, raw) })).toBe(401);
    const old = String(NOW / 1000 - 600);
    expect(await post(raw, { "x-founderos-timestamp": old, "x-founderos-signature": independent(SECRET, old, DELIVERY, raw) })).toBe(401);
    expect(await post(raw, { "x-founderos-signature": "" })).toBe(401);
    expect(act).not.toHaveBeenCalled();
  });
  it("a repeat delivery id gives 200 and no second action", async () => {
    expect(await post(body())).toBe(200);
    expect(await post(body())).toBe(200);
    expect(act).toHaveBeenCalledTimes(1);
  });
  it("410 when the row is no longer valid, and for a payload that is not ours", async () => {
    act.mockResolvedValue("stale");
    expect(await post(body())).toBe(410);
    expect(await post(body({ source: "other" }))).toBe(410);
    expect(await post(body({ delivery_id: "decision:zzz:action" }))).toBe(410);
  });
  it("a failed action releases the claim so the retry acts", async () => {
    act.mockResolvedValueOnce("failed");
    expect(await post(body())).toBe(500);
    expect(release).toHaveBeenCalledWith(DELIVERY);
    expect(await post(body())).toBe(200);
    expect(act).toHaveBeenCalledTimes(2);
  });
  it("no secret or a GET is 404; flag off removes the path", async () => {
    secret = null;
    expect(await post(body())).toBe(404);
    secret = SECRET;
    expect(await post("", {}, "GET")).toBe(404);
    expect(isCallbackPath(CALLBACK_PATH)).toBe(true);
    delete process.env["HANDOFF_QUEUE_ENABLED"];
    expect(isCallbackPath(CALLBACK_PATH)).toBe(false);
  });
});

describe("acting on an answer", () => {
  const snap = { rowId: ROW, chatId: "888", profileId: "pushkar-nl-tech", company: "Acme", title: "Support", targetUrl: "https://jobs.example.test/1" };
  const open = { id: ROW, stage: "screened", applied_at: null, skipped_at: null };
  const mk = (row: unknown, snapshot: unknown = snap) => {
    const text = vi.fn(async () => undefined);
    const skip = vi.fn(async () => ({ ok: true as const, already: null }));
    return { text, skip, deps: { loadSnapshot: () => snapshot as never, loadRow: async () => row as never, skip: skip as never, senderFor: () => ({ text }), linkFor: () => "https://apply.example.test/apply/tok" } };
  };
  it("Copy answers sends the hand-off card once", async () => {
    const m = mk(open);
    expect(await actOnAnswer(ROW, "Copy answers", m.deps)).toBe("done");
    expect(m.text).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(m.text.mock.calls[0])).toContain("/handoff");
  });
  it("Skip marks the row skipped and sends nothing", async () => {
    const m = mk(open);
    expect(await actOnAnswer(ROW, "Skip", m.deps)).toBe("done");
    expect(m.skip).toHaveBeenCalledTimes(1);
    expect(m.text).not.toHaveBeenCalled();
  });
  it("is stale (no action) when applied, skipped, gone, snapshot missing, or an unknown answer", async () => {
    for (const m of [mk({ ...open, stage: "applied" }), mk({ ...open, skipped_at: new Date() }), mk(null), mk(open, null)]) {
      expect(await actOnAnswer(ROW, "Copy answers", m.deps)).toBe("stale");
      expect(m.text).not.toHaveBeenCalled();
      expect(m.skip).not.toHaveBeenCalled();
    }
    expect(await actOnAnswer(ROW, "Maybe", mk(open).deps)).toBe("stale");
  });
});

describe("a broken request never escapes the handler", () => {
  it("a body stream error answers 400 instead of rejecting (an unhandled rejection exits the jobs bot)", async () => {
    const { PassThrough } = await import("node:stream");
    const req = Object.assign(new PassThrough(), { method: "POST", headers: {}, url: CALLBACK_PATH });
    let status = 0;
    const res = { writeHead: (s: number) => ((status = s), { end: () => undefined }) };
    const done = handleHandoffCallback(req as never, res as never, {
      now: () => NOW, secret: () => SECRET, act: vi.fn(), release: vi.fn(), claim: vi.fn(),
    });
    req.destroy(new Error("client aborted"));
    await expect(done).resolves.toBeUndefined();
    expect(status).toBe(400);
  });
});
