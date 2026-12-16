/**
 * FounderOS — client for the server's GitHub sign-in helper
 * =========================================================
 * The helper listens on /run/gh-login.sock (docs/plans/2026-12-16-telegram-github-login.md, "Socket
 * contract") and signs in `claude-agent`'s gh with GitHub's device flow. One connection is one
 * request. Closing the connection cancels a login. Every failure comes back as a typed result:
 * nothing here throws or hangs.
 *
 * Nothing here logs: the one-time code passes through these objects and must never reach a log line.
 */

import type { GithubAccount, PushState } from "../infra/github-probe.js";
import { openLineChannel } from "./socket-lines.js";

/** The page where he types the code. The button always opens this, whatever the helper says. */
export const GITHUB_DEVICE_URL = "https://github.com/login/device";
/** GitHub's device codes last 15 minutes; used when the helper does not say. */
export const DEFAULT_CODE_LIFETIME_SEC = 900;

export type GithubFailReason =
  | "bad_request"
  | "busy"
  | "unavailable"
  | "expired"
  | "denied"
  | "wrong_account"
  | "not_saved"
  /** The helper is missing, refused, silent, closed early or sent nonsense. */
  | "not_answering";

export type GithubStatusResult = { readonly ok: true; readonly accounts: GithubAccount[] } | { readonly ok: false; readonly reason: "not_answering" };

export type GithubFinal = { readonly kind: "done"; readonly login: string; readonly push: PushState } | { readonly kind: "failed"; readonly reason: GithubFailReason };

export interface GithubLoginAttempt {
  /** Wait for GitHub's verdict: `done` or `failed`. A closed attempt answers `not_answering`. */
  result(): Promise<GithubFinal>;
  /** Cancel the attempt: the helper kills the login when the connection closes. */
  close(): void;
}

export type GithubStartResult =
  | { readonly ok: true; readonly userCode: string; readonly expiresInSec: number; readonly attempt: GithubLoginAttempt }
  | { readonly ok: false; readonly reason: GithubFailReason };

export interface GithubClientOptions {
  readonly socketPath?: string;
  readonly connectTimeoutMs?: number;
  /** Wait for the status answer (the helper runs a token check and a push probe) and for the code. */
  readonly replyTimeoutMs?: number;
  /** Added to the code's lifetime while waiting for the verdict: the helper saves and probes after GitHub confirms. */
  readonly finalSlackMs?: number;
}

const DEFAULTS = { connectTimeoutMs: 5_000, replyTimeoutMs: 30_000, finalSlackMs: 60_000 } as const;
const FAIL_REASONS: ReadonlySet<string> = new Set(["bad_request", "busy", "unavailable", "expired", "denied", "wrong_account", "not_saved"]);
const PUSH_STATES: ReadonlySet<string> = new Set(["ok", "email_unverified", "denied", "no_token", "error"]);
/** GitHub's device code: two groups of four letters or digits. */
const USER_CODE_SHAPE = /^[A-Z0-9]{4}-[A-Z0-9]{4}$/;

export function githubLoginSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  return env["GH_LOGIN_SOCKET"]?.trim() || "/run/gh-login.sock";
}

function failReason(v: Record<string, unknown>): GithubFailReason {
  const r = v["reason"];
  return typeof r === "string" && FAIL_REASONS.has(r) ? (r as GithubFailReason) : "unavailable";
}

function pushState(v: unknown): PushState {
  return typeof v === "string" && PUSH_STATES.has(v) ? (v as PushState) : "error";
}

function asAccount(v: unknown): GithubAccount | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (typeof o["account"] !== "string" || typeof o["tokenOk"] !== "boolean") return null;
  const login = typeof o["login"] === "string" && o["login"] ? o["login"] : null;
  return { account: o["account"], login, tokenOk: o["tokenOk"], push: pushState(o["push"]) };
}

export async function fetchGithubStatus(opts: GithubClientOptions = {}): Promise<GithubStatusResult> {
  const o = { ...DEFAULTS, ...opts };
  const ch = await openLineChannel(o.socketPath ?? githubLoginSocketPath(), o.connectTimeoutMs);
  if (!ch) return { ok: false, reason: "not_answering" };
  try {
    ch.send({ op: "status" });
    const line = await ch.next(o.replyTimeoutMs);
    if (line.kind !== "msg" || line.value["event"] !== "status" || !Array.isArray(line.value["accounts"])) return { ok: false, reason: "not_answering" };
    return { ok: true, accounts: line.value["accounts"].map(asAccount).filter((a): a is GithubAccount => a !== null) };
  } finally {
    ch.close();
  }
}

/** Start a device-flow login for claude-agent. On success the connection stays open until the verdict or `close()`. */
export async function startGithubLogin(opts: GithubClientOptions = {}): Promise<GithubStartResult> {
  const o = { ...DEFAULTS, ...opts };
  const ch = await openLineChannel(o.socketPath ?? githubLoginSocketPath(), o.connectTimeoutMs);
  if (!ch) return { ok: false, reason: "not_answering" };
  ch.send({ op: "login" });
  const line = await ch.next(o.replyTimeoutMs);
  if (line.kind === "msg" && line.value["event"] === "failed") {
    ch.close();
    return { ok: false, reason: failReason(line.value) };
  }
  const v = line.kind === "msg" ? line.value : null;
  const userCode = v && v["event"] === "code" && typeof v["userCode"] === "string" ? v["userCode"].trim().toUpperCase() : "";
  if (!USER_CODE_SHAPE.test(userCode)) {
    ch.close();
    return { ok: false, reason: "not_answering" };
  }
  const raw = v?.["expiresInSec"];
  const expiresInSec = typeof raw === "number" && Number.isFinite(raw) && raw > 0 ? raw : DEFAULT_CODE_LIFETIME_SEC;
  let closed = false;
  const attempt: GithubLoginAttempt = {
    async result() {
      if (closed) return { kind: "failed", reason: "not_answering" };
      const reply = await ch.next(expiresInSec * 1000 + o.finalSlackMs);
      ch.close();
      if (reply.kind !== "msg") return { kind: "failed", reason: "not_answering" };
      const r = reply.value;
      if (r["event"] === "failed") return { kind: "failed", reason: failReason(r) };
      if (r["event"] === "done" && typeof r["login"] === "string" && r["login"]) return { kind: "done", login: r["login"], push: pushState(r["push"]) };
      return { kind: "failed", reason: "not_answering" };
    },
    close() {
      closed = true;
      ch.close();
    },
  };
  return { ok: true, userCode, expiresInSec, attempt };
}
