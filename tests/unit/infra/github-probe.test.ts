/** The in-process GitHub check for the account the bot runs as: a fake command runner, no network. */
import { existsSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
  EMAIL_UNVERIFIED_TEXT,
  PROBE_REF,
  PROBE_REPO_URL,
  classifyPush,
  classifyTokenFailure,
  probeGithubAccount,
  type CommandResult,
  type RunCommand,
} from "../../../src/infra/github-probe.js";

const ok = (stdout = ""): CommandResult => ({ code: 0, stdout, stderr: "" });
const fail = (stderr: string, code: number | null = 128): CommandResult => ({ code, stdout: "", stderr });
const EMAIL_REFUSAL = `remote: ${EMAIL_UNVERIFIED_TEXT}\nfatal: unable to access '${PROBE_REPO_URL}/': The requested URL returned error: 403`;

/** A runner that answers gh and the push from a script and records every call with its cwd. */
function fakeRun(answers: { gh: CommandResult; push?: CommandResult }) {
  const calls: Array<{ cmd: string; args: readonly string[]; cwd?: string; env?: NodeJS.ProcessEnv }> = [];
  const run: RunCommand = async (cmd, args, opts) => {
    calls.push({ cmd, args, cwd: opts.cwd, env: opts.env });
    if (cmd === "gh") return answers.gh;
    if (args.includes("push")) return answers.push ?? ok();
    return ok();
  };
  return { run, calls };
}

describe("classifyPush", () => {
  it("reads a clean dry run as ok", () => {
    expect(classifyPush(ok("To github.com:x\n * [new branch] HEAD -> zz-push-probe"))).toBe("ok");
  });

  it("maps GitHub's unverified-email refusal to email_unverified, not to a plain denial", () => {
    expect(classifyPush(fail(EMAIL_REFUSAL))).toBe("email_unverified");
  });

  it("maps another 403 to denied", () => {
    expect(classifyPush(fail("remote: Permission to pushkarverma3698/founderos-tracker.git denied to someone.\nfatal: ... error: 403"))).toBe("denied");
  });

  it("maps a missing or refused credential to no_token", () => {
    expect(classifyPush(fail("fatal: could not read Username for 'https://github.com': terminal prompts disabled"))).toBe("no_token");
    expect(classifyPush(fail("remote: Invalid username or password.\nfatal: Authentication failed"))).toBe("no_token");
  });

  it("does NOT call a network failure or a timeout a refusal", () => {
    expect(classifyPush(fail("fatal: unable to access: Could not resolve host: github.com"))).toBe("error");
    expect(classifyPush(fail("Command failed: git push (timeout)", null))).toBe("error");
  });
});

describe("classifyTokenFailure", () => {
  it("tells no token from GitHub not answering", () => {
    expect(classifyTokenFailure(fail("To get started with GitHub CLI, please run:  gh auth login", 4))).toBe("no_token");
    expect(classifyTokenFailure(fail("gh: Bad credentials (HTTP 401)", 1))).toBe("no_token");
    expect(classifyTokenFailure(fail("error connecting to api.github.com", 1))).toBe("error");
    expect(classifyTokenFailure(fail("spawn gh ENOENT", null))).toBe("error");
  });
});

describe("probeGithubAccount", () => {
  it("a working token that may push reads as signed in, pushes OK", async () => {
    const f = fakeRun({ gh: ok("pushkarverma3698\n") });
    expect(await probeGithubAccount("founderos", f.run)).toEqual({ account: "founderos", login: "pushkarverma3698", tokenOk: true, push: "ok" });
    expect(f.calls[0]).toMatchObject({ cmd: "gh", args: ["api", "user", "--jq", ".login"] });
  });

  it("pushes a dry run of HEAD to the probe ref with gh's credential helper and no prompt, then removes the temp repo", async () => {
    const f = fakeRun({ gh: ok("pushkarverma3698\n"), push: fail(EMAIL_REFUSAL) });
    expect((await probeGithubAccount("founderos", f.run)).push).toBe("email_unverified");
    const push = f.calls.find((c) => c.args.includes("push"))!;
    expect(push.args).toEqual(expect.arrayContaining(["--dry-run", PROBE_REPO_URL, `HEAD:${PROBE_REF}`, "credential.helper=!gh auth git-credential"]));
    expect(push.env?.["GIT_TERMINAL_PROMPT"]).toBe("0");
    expect(push.cwd).toBeTruthy();
    expect(f.calls.filter((c) => c.cmd === "git").every((c) => c.cwd === push.cwd)).toBe(true);
    expect(existsSync(push.cwd!)).toBe(false);
  });

  it("skips the push probe when there is no token", async () => {
    const f = fakeRun({ gh: fail("please run: gh auth login", 4) });
    expect(await probeGithubAccount("founderos", f.run)).toEqual({ account: "founderos", login: null, tokenOk: false, push: "no_token" });
    expect(f.calls).toHaveLength(1);
  });
});
