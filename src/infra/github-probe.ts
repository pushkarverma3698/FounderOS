/**
 * FounderOS — does GitHub accept work from this server account?
 * =============================================================
 * Spec: docs/plans/2026-12-16-telegram-github-login.md. `gh auth status` stayed green on 2026-12-16
 * while every push failed with "You must verify your email address", so a token check alone proves
 * nothing. This runs the two checks the server's sign-in helper runs, for the account the bot itself
 * runs as (`founderos`):
 *   1. `gh api user --jq .login`: the token works, and whose it is.
 *   2. a push probe: `git push --dry-run` of an empty commit to a ref that does not exist on a fixed
 *      repo. A dry run still asks GitHub, so it checks the email and push rights and writes nothing.
 *
 * Never throws and never logs: the output can carry the login, and nothing here needs a log line.
 */

import { execFile } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** The repo the push probe asks about. Read access is enough to reach the push check; nothing is written. */
export const PROBE_REPO_URL = "https://github.com/pushkarverma3698/founderos-tracker.git";
/** A ref that does not exist, so even a real push would only create a branch nobody reads. */
export const PROBE_REF = "refs/heads/zz-push-probe";
/** How long one gh or git call may take before it counts as GitHub not answering. */
export const PROBE_TIMEOUT_MS = 20_000;
/** GitHub's words when the account email is unverified (prod 2026-12-16). */
export const EMAIL_UNVERIFIED_TEXT = "You must verify your email address";
/** Most output kept from one call: enough for GitHub's error lines. */
const MAX_OUTPUT_BYTES = 256 * 1024;

export type PushState = "ok" | "email_unverified" | "denied" | "no_token" | "error";

export interface GithubAccount {
  readonly account: string;
  readonly login: string | null;
  readonly tokenOk: boolean;
  readonly push: PushState;
}

export interface CommandResult {
  /** The exit code; null when the command could not start or was killed by the timeout. */
  readonly code: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

export type RunCommand = (cmd: string, args: readonly string[], opts: { readonly cwd?: string; readonly env?: NodeJS.ProcessEnv }) => Promise<CommandResult>;

/** Phrases git and gh print when there is no usable token (as opposed to a refusal or a dead network). */
const NO_TOKEN_TEXT = ["gh auth login", "not logged in", "bad credentials", "http 401", "authentication failed", "could not read username", "invalid username or password", "terminal prompts disabled"] as const;
/** Phrases for a token that works but may not push. */
const DENIED_TEXT = ["403", "permission to", "denied to", "access denied"] as const;

function mentions(output: string, phrases: readonly string[]): boolean {
  const o = output.toLowerCase();
  return phrases.some((p) => o.includes(p));
}

/** What the push probe's exit code and output mean. Pure. */
export function classifyPush(r: CommandResult): PushState {
  const output = `${r.stdout}\n${r.stderr}`;
  if (r.code === 0) return "ok";
  if (output.includes(EMAIL_UNVERIFIED_TEXT)) return "email_unverified";
  if (r.code === null) return "error";
  if (mentions(output, NO_TOKEN_TEXT)) return "no_token";
  if (mentions(output, DENIED_TEXT)) return "denied";
  return "error";
}

/** What a failed `gh api user` means: no token at all, or GitHub (or gh) not answering. Pure. */
export function classifyTokenFailure(r: CommandResult): PushState {
  if (r.code === null) return "error";
  return mentions(`${r.stdout}\n${r.stderr}`, NO_TOKEN_TEXT) ? "no_token" : "error";
}

export const runCommand: RunCommand = (cmd, args, opts) =>
  new Promise((resolve) => {
    execFile(
      cmd,
      [...args],
      { cwd: opts.cwd, env: opts.env, timeout: PROBE_TIMEOUT_MS, maxBuffer: MAX_OUTPUT_BYTES, encoding: "utf8" },
      (err, stdout, stderr) => {
        if (!err) {
          resolve({ code: 0, stdout, stderr });
          return;
        }
        // A missing binary (ENOENT) or a timeout has no numeric code: that is `null`, "not answering".
        const code = typeof err.code === "number" && !err.killed ? err.code : null;
        resolve({ code, stdout: stdout ?? "", stderr: stderr || err.message });
      },
    );
  });

/** The git environment of the probe: no prompt can hang it, and gh's token answers for github.com. */
function probeEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return { ...base, GIT_TERMINAL_PROMPT: "0", GCM_INTERACTIVE: "never" };
}

/** `git push --dry-run` from a throwaway repo. The temp dir is removed on every path. */
export async function pushProbe(run: RunCommand = runCommand, base: NodeJS.ProcessEnv = process.env): Promise<PushState> {
  const dir = await mkdtemp(join(tmpdir(), "gh-push-probe-"));
  const env = probeEnv(base);
  try {
    const init = await run("git", ["init", "-q"], { cwd: dir, env });
    if (init.code !== 0) return "error";
    const commit = await run("git", ["-c", "user.name=push-probe", "-c", "user.email=push-probe@localhost", "commit", "-q", "--allow-empty", "-m", "push probe"], { cwd: dir, env });
    if (commit.code !== 0) return "error";
    // Empty the helper list first, then use gh's: the probe tests gh's token, not a cached password.
    const push = await run(
      "git",
      ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential", "push", "--dry-run", PROBE_REPO_URL, `HEAD:${PROBE_REF}`],
      { cwd: dir, env },
    );
    return classifyPush(push);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/** Both checks for the account this process runs as. */
export async function probeGithubAccount(account: string, run: RunCommand = runCommand, base: NodeJS.ProcessEnv = process.env): Promise<GithubAccount> {
  const user = await run("gh", ["api", "user", "--jq", ".login"], { env: base });
  const login = user.code === 0 ? user.stdout.trim() || null : null;
  if (!login) return { account, login: null, tokenOk: false, push: classifyTokenFailure(user) };
  return { account, login, tokenOk: true, push: await pushProbe(run, base) };
}
