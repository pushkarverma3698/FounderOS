/** The GitHub sign-in helper client, against a real node:net server on a temp Unix socket. */
import { afterEach, describe, expect, it } from "vitest";
import { DEFAULT_CODE_LIFETIME_SEC, fetchGithubStatus, githubLoginSocketPath, startGithubLogin } from "../../../src/gateway/github-login-client.js";
import { startFakeHelper, type FakeHelper } from "../../helpers/login-helper-server.js";

let helper: FakeHelper | undefined;
afterEach(async () => {
  await helper?.stop();
  helper = undefined;
});
const fast = { replyTimeoutMs: 300, connectTimeoutMs: 300, finalSlackMs: 300 };
const CODE = { event: "code", userCode: "ABCD-1234", url: "https://github.com/login/device", expiresInSec: 900 } as const;
const MISSING = "/tmp/definitely-missing-gh.sock";

describe("fetchGithubStatus", () => {
  it("returns the accounts and drops malformed ones; an unknown push state reads as error", async () => {
    helper = await startFakeHelper((req, c) => {
      expect(req).toEqual({ op: "status" });
      c.send({ event: "status", accounts: [{ account: "claude-agent", login: "pushkarverma3698", tokenOk: true, push: "email_unverified" }, { account: "x", login: null, tokenOk: false, push: "weird" }, { nope: 1 }] });
    });
    expect(await fetchGithubStatus({ socketPath: helper.path, ...fast })).toEqual({
      ok: true,
      accounts: [
        { account: "claude-agent", login: "pushkarverma3698", tokenOk: true, push: "email_unverified" },
        { account: "x", login: null, tokenOk: false, push: "error" },
      ],
    });
  });

  it("says not_answering for a missing socket, a silent helper within the timeout, an early close and nonsense", async () => {
    expect(await fetchGithubStatus({ socketPath: MISSING, ...fast })).toEqual({ ok: false, reason: "not_answering" });
    for (const behave of [() => undefined, (_r: unknown, c: { sock: { end(): void } }) => c.sock.end(), (_r: unknown, c: { raw(t: string): void }) => c.raw("not json\n")]) {
      helper = await startFakeHelper(behave as never);
      const t = Date.now();
      expect(await fetchGithubStatus({ socketPath: helper.path, ...fast })).toEqual({ ok: false, reason: "not_answering" });
      expect(Date.now() - t).toBeLessThan(1500);
      await helper.stop();
    }
    helper = undefined;
  });
});

describe("startGithubLogin", () => {
  it("gets the code, then the verdict, on one connection", async () => {
    const seen: unknown[] = [];
    helper = await startFakeHelper((req, c) => {
      seen.push(req);
      c.send(CODE);
      setTimeout(() => c.send({ event: "done", login: "pushkarverma3698", push: "ok" }), 30);
    });
    const r = await startGithubLogin({ socketPath: helper.path, ...fast });
    if (!r.ok) throw new Error("expected a code");
    expect([r.userCode, r.expiresInSec]).toEqual(["ABCD-1234", 900]);
    expect(await r.attempt.result()).toEqual({ kind: "done", login: "pushkarverma3698", push: "ok" });
    expect(seen).toEqual([{ op: "login" }]);
  });

  it.each(["bad_request", "busy", "unavailable", "expired", "denied", "wrong_account", "not_saved"] as const)("passes the failure %s through", async (reason) => {
    helper = await startFakeHelper((_r, c) => {
      c.send(CODE);
      c.send({ event: "failed", reason });
    });
    const r = await startGithubLogin({ socketPath: helper.path, ...fast });
    if (!r.ok) throw new Error("expected a code");
    expect(await r.attempt.result()).toEqual({ kind: "failed", reason });
  });

  it("returns a failure sent instead of a code, and maps an unknown reason to unavailable", async () => {
    helper = await startFakeHelper((_r, c) => c.send({ event: "failed", reason: "busy" }));
    expect(await startGithubLogin({ socketPath: helper.path, ...fast })).toEqual({ ok: false, reason: "busy" });
    await helper.stop();
    helper = await startFakeHelper((_r, c) => c.send({ event: "failed", reason: "weird" }));
    expect(await startGithubLogin({ socketPath: helper.path, ...fast })).toEqual({ ok: false, reason: "unavailable" });
  });

  it("refuses a code that is not GitHub's shape, and defaults a missing lifetime to 15 minutes", async () => {
    helper = await startFakeHelper((_r, c) => c.send({ ...CODE, userCode: "<b>x</b>" }));
    expect(await startGithubLogin({ socketPath: helper.path, ...fast })).toEqual({ ok: false, reason: "not_answering" });
    await helper.stop();
    helper = await startFakeHelper((_r, c) => c.send({ event: "code", userCode: "WXYZ-0000" }));
    const r = await startGithubLogin({ socketPath: helper.path, ...fast });
    expect(r.ok && r.expiresInSec).toBe(DEFAULT_CODE_LIFETIME_SEC);
    if (r.ok) r.attempt.close();
  });

  it("says not_answering for a missing socket, a silent helper and an early close", async () => {
    expect(await startGithubLogin({ socketPath: MISSING, ...fast })).toEqual({ ok: false, reason: "not_answering" });
    for (const behave of [() => undefined, (_r: unknown, c: { sock: { end(): void } }) => c.sock.end()]) {
      helper = await startFakeHelper(behave as never);
      expect(await startGithubLogin({ socketPath: helper.path, ...fast })).toEqual({ ok: false, reason: "not_answering" });
      await helper.stop();
    }
    helper = undefined;
  });

  it("a helper that hangs up after the code, or stays silent past the lifetime, ends as not_answering", async () => {
    helper = await startFakeHelper((_r, c) => {
      c.send(CODE);
      c.sock.end();
    });
    const a = await startGithubLogin({ socketPath: helper.path, ...fast });
    if (!a.ok) throw new Error("expected a code");
    expect(await a.attempt.result()).toEqual({ kind: "failed", reason: "not_answering" });
    await helper.stop();
    helper = await startFakeHelper((_r, c) => c.send({ ...CODE, expiresInSec: 0.1 }));
    const b = await startGithubLogin({ socketPath: helper.path, ...fast });
    if (!b.ok) throw new Error("expected a code");
    const t = Date.now();
    expect(await b.attempt.result()).toEqual({ kind: "failed", reason: "not_answering" });
    expect(Date.now() - t).toBeLessThan(1500);
  });

  it("close() cancels the attempt by closing the connection", async () => {
    helper = await startFakeHelper((_r, c) => c.send(CODE));
    const r = await startGithubLogin({ socketPath: helper.path, ...fast });
    if (!r.ok) throw new Error("expected a code");
    r.attempt.close();
    await new Promise((res) => setTimeout(res, 50));
    expect(helper.conns[0]?.closed).toBe(true);
    expect(await r.attempt.result()).toEqual({ kind: "failed", reason: "not_answering" });
  });
});

describe("githubLoginSocketPath", () => {
  it("defaults to /run/gh-login.sock and honours GH_LOGIN_SOCKET", () => {
    expect(githubLoginSocketPath({})).toBe("/run/gh-login.sock");
    expect(githubLoginSocketPath({ GH_LOGIN_SOCKET: " /tmp/g.sock " })).toBe("/tmp/g.sock");
  });
});
