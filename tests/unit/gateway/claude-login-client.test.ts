/** The sign-in helper client, against a real node:net server on a temp Unix socket. */
import { afterEach, describe, expect, it } from "vitest";
import { fetchAccountStatus, loginSocketPath, startLogin } from "../../../src/gateway/claude-login-client.js";
import { LINK, startFakeHelper, type FakeHelper } from "../../helpers/login-helper-server.js";

let helper: FakeHelper | undefined;
afterEach(async () => {
  await helper?.stop();
  helper = undefined;
});
const fast = { replyTimeoutMs: 300, codeTimeoutMs: 300, connectTimeoutMs: 300 };

describe("fetchAccountStatus", () => {
  it("returns the accounts", async () => {
    helper = await startFakeHelper((req, c) => {
      expect(req).toEqual({ op: "status" });
      c.send({ event: "status", accounts: [{ profile: "main", email: "a@example.test", loggedIn: true, loginExpiresAt: "2026-12-23T10:00:00Z" }, { profile: "alt", email: null, loggedIn: false, loginExpiresAt: null }, { nope: 1 }] });
    });
    const r = await fetchAccountStatus({ socketPath: helper.path, ...fast });
    expect(r).toEqual({
      ok: true,
      accounts: [
        { profile: "main", email: "a@example.test", loggedIn: true, loginExpiresAt: "2026-12-23T10:00:00Z" },
        { profile: "alt", email: null, loggedIn: false, loginExpiresAt: null },
      ],
    });
  });

  it("reads a JSON line split across chunks", async () => {
    helper = await startFakeHelper((_req, c) => {
      const line = JSON.stringify({ event: "status", accounts: [{ profile: "main", email: null, loggedIn: false, loginExpiresAt: null }] });
      c.raw(line.slice(0, 20));
      setTimeout(() => c.raw(`${line.slice(20, 50)}`), 20);
      setTimeout(() => c.raw(`${line.slice(50)}\n`), 40);
    });
    const r = await fetchAccountStatus({ socketPath: helper.path, ...fast });
    expect(r.ok && r.accounts[0]?.profile).toBe("main");
  });

  it("says not_answering when the socket is missing", async () => {
    expect(await fetchAccountStatus({ socketPath: "/tmp/definitely-missing-cl.sock", ...fast })).toEqual({ ok: false, reason: "not_answering" });
  });

  it("says not_answering, within the timeout, when the helper is silent", async () => {
    helper = await startFakeHelper(() => undefined);
    const t = Date.now();
    expect(await fetchAccountStatus({ socketPath: helper.path, ...fast })).toEqual({ ok: false, reason: "not_answering" });
    expect(Date.now() - t).toBeLessThan(1500);
  });

  it("says not_answering when the helper closes without a word, or sends nonsense or an oversize line", async () => {
    helper = await startFakeHelper((_r, c) => c.sock.end());
    expect(await fetchAccountStatus({ socketPath: helper.path, ...fast })).toEqual({ ok: false, reason: "not_answering" });
    await helper.stop();
    helper = await startFakeHelper((_r, c) => c.raw("not json\n"));
    expect(await fetchAccountStatus({ socketPath: helper.path, ...fast })).toEqual({ ok: false, reason: "not_answering" });
    await helper.stop();
    helper = await startFakeHelper((_r, c) => c.raw("x".repeat(20_000)));
    expect(await fetchAccountStatus({ socketPath: helper.path, ...fast })).toEqual({ ok: false, reason: "not_answering" });
  });
});

describe("startLogin", () => {
  it("gets the link, then a code that is incomplete, then good", async () => {
    const seen: unknown[] = [];
    let n = 0;
    helper = await startFakeHelper((req, c) => {
      seen.push(req);
      if (req["op"] === "login") c.send(LINK);
      else c.send(++n === 1 ? { event: "incomplete" } : { event: "done", loginExpiresAt: "2026-12-23T10:00:00Z", restarted: 2, busy: 1 });
    });
    const r = await startLogin("main", { socketPath: helper.path, ...fast });
    if (!r.ok) throw new Error("expected a link");
    expect([r.url, r.email, r.expiresInSec]).toEqual([LINK.url, LINK.email, 600]);
    expect(await r.attempt.sendCode("abc")).toEqual({ kind: "incomplete" });
    expect(await r.attempt.sendCode("abc#def")).toEqual({ kind: "done", loginExpiresAt: "2026-12-23T10:00:00Z", restarted: 2, busy: 1 });
    expect(seen).toEqual([{ op: "login", profile: "main" }, { op: "code", code: "abc" }, { op: "code", code: "abc#def" }]);
    r.attempt.close();
  });

  it.each(["bad_request", "busy", "unavailable", "rejected", "wrong_account", "verification_required", "expired", "not_saved"] as const)("passes the failure %s through", async (reason) => {
    helper = await startFakeHelper((req, c) => {
      if (req["op"] === "login") c.send(LINK);
      else c.send({ event: "failed", reason });
    });
    const r = await startLogin("alt", { socketPath: helper.path, ...fast });
    if (!r.ok) throw new Error("expected a link");
    expect(await r.attempt.sendCode("x#y")).toEqual({ kind: "failed", reason });
  });

  it("returns a failure the helper sends instead of a link, and maps an unknown reason to unavailable", async () => {
    helper = await startFakeHelper((_r, c) => c.send({ event: "failed", reason: "busy" }));
    expect(await startLogin("main", { socketPath: helper.path, ...fast })).toEqual({ ok: false, reason: "busy" });
    await helper.stop();
    helper = await startFakeHelper((_r, c) => c.send({ event: "failed", reason: "weird" }));
    expect(await startLogin("main", { socketPath: helper.path, ...fast })).toEqual({ ok: false, reason: "unavailable" });
  });

  it("says not_answering for a missing socket, a silent helper, an early close and a bad first line", async () => {
    expect(await startLogin("main", { socketPath: "/tmp/definitely-missing-cl.sock", ...fast })).toEqual({ ok: false, reason: "not_answering" });
    for (const behave of [() => undefined, (_r: unknown, c: { sock: { end(): void } }) => c.sock.end(), (_r: unknown, c: { send(o: object): void }) => c.send({ event: "status" })]) {
      helper = await startFakeHelper(behave as never);
      expect(await startLogin("main", { socketPath: helper.path, ...fast })).toEqual({ ok: false, reason: "not_answering" });
      await helper.stop();
    }
    helper = undefined;
  });

  it("says not_answering when the helper goes silent or closes after the code", async () => {
    helper = await startFakeHelper((req, c) => {
      if (req["op"] === "login") c.send(LINK);
      else if (req["code"] === "silent") return;
      else c.sock.end();
    });
    const a = await startLogin("main", { socketPath: helper.path, ...fast });
    if (!a.ok) throw new Error("expected a link");
    expect(await a.attempt.sendCode("silent")).toEqual({ kind: "failed", reason: "not_answering" });
    const b = await startLogin("main", { socketPath: helper.path, ...fast });
    if (!b.ok) throw new Error("expected a link");
    expect(await b.attempt.sendCode("closing")).toEqual({ kind: "failed", reason: "not_answering" });
    expect(await b.attempt.sendCode("again")).toEqual({ kind: "failed", reason: "not_answering" });
  });

  it("a code sent after the helper timed out and hung up reads as expired, not as a dead helper", async () => {
    helper = await startFakeHelper((_r, c) => {
      c.send(LINK);
      c.send({ event: "failed", reason: "expired" });
      c.sock.end();
    });
    const r = await startLogin("main", { socketPath: helper.path, ...fast });
    if (!r.ok) throw new Error("expected a link");
    await new Promise((res) => setTimeout(res, 50));
    expect(await r.attempt.sendCode("x#y")).toEqual({ kind: "failed", reason: "expired" });
  });

  it("close() cancels the attempt by closing the connection", async () => {
    helper = await startFakeHelper((_r, c) => c.send(LINK));
    const r = await startLogin("main", { socketPath: helper.path, ...fast });
    if (!r.ok) throw new Error("expected a link");
    r.attempt.close();
    await new Promise((res) => setTimeout(res, 50));
    expect(helper.conns[0]?.closed).toBe(true);
    expect(await r.attempt.sendCode("x#y")).toEqual({ kind: "failed", reason: "not_answering" });
  });
});

describe("loginSocketPath", () => {
  it("defaults to /run/claude-login.sock and honours CLAUDE_LOGIN_SOCKET", () => {
    expect(loginSocketPath({})).toBe("/run/claude-login.sock");
    expect(loginSocketPath({ CLAUDE_LOGIN_SOCKET: " /tmp/t.sock " })).toBe("/tmp/t.sock");
  });
});
