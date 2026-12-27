/**
 * FounderOS — client for the server's Claude sign-in helper
 * =========================================================
 * The helper listens on a Unix socket (docs/plans/2026-12-14-telegram-claude-login.md, "Socket contract").
 * One connection is one request; one JSON object per line, at most 8 KB. Closing the connection
 * cancels a login. Every failure comes back as a typed result: nothing here throws or hangs, because
 * a missing, silent or half-dead helper is an expected state, not an error.
 *
 * Nothing here logs: the code, the link and the email pass through these objects and must never
 * reach a log line.
 */

import { openLineChannel as open } from "./socket-lines.js";

export const LOGIN_PROFILES = ["main", "alt", "alt2"] as const;
export type LoginProfile = string;

export type FailReason =
  | "bad_request"
  | "busy"
  | "unavailable"
  | "rejected"
  | "wrong_account"
  | "verification_required"
  | "already_exists"
  | "needs_provision"
  | "expired"
  | "not_saved"
  /** The helper is missing, refused, silent, closed early or sent nonsense. */
  | "not_answering";

export interface AccountStatus {
  readonly profile: string;
  readonly harness?: string;
  readonly email: string | null;
  readonly loggedIn: boolean;
  readonly loginExpiresAt: string | null;
}

export type CodeResult =
  | { readonly kind: "incomplete" }
  | { readonly kind: "done"; readonly loginExpiresAt: string | null; readonly restarted: number; readonly busy: number; readonly harness?: string }
  | { readonly kind: "failed"; readonly reason: FailReason };

export interface LoginAttempt {
  /** Send the pasted code (or API key when op="key") and wait for the helper's answer. `incomplete` leaves the attempt open. */
  sendCode(code: string, op?: "code" | "key"): Promise<CodeResult>;
  /** Cancel (or finish with) the attempt: the helper kills the login when the connection closes. */
  close(): void;
}

export type StatusResult = { readonly ok: true; readonly accounts: AccountStatus[] } | { readonly ok: false; readonly reason: FailReason };
export type StartResult =
  | {
      readonly ok: true;
      readonly mode?: "code" | "key";
      readonly profile?: string;
      readonly url: string;
      readonly email: string;
      readonly expiresInSec: number;
      readonly harness?: string;
      readonly attempt: LoginAttempt;
    }
  | { readonly ok: false; readonly reason: FailReason };

export interface ClientOptions {
  readonly socketPath?: string;
  readonly connectTimeoutMs?: number;
  /** Wait for the status answer and for the link (the helper starts a login first). */
  readonly replyTimeoutMs?: number;
  /** Wait for the verdict on a code: the helper checks it, saves it and restarts sessions. */
  readonly codeTimeoutMs?: number;
}

const DEFAULTS = { connectTimeoutMs: 5_000, replyTimeoutMs: 30_000, codeTimeoutMs: 90_000 } as const;
const FAIL_REASONS: ReadonlySet<string> = new Set([
  "bad_request",
  "busy",
  "unavailable",
  "rejected",
  "wrong_account",
  "verification_required",
  "already_exists",
  "needs_provision",
  "expired",
  "not_saved",
]);

export function loginSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  return env["CLAUDE_LOGIN_SOCKET"]?.trim() || "/run/claude-login.sock";
}

function failReason(v: Record<string, unknown>): FailReason {
  const r = v["reason"];
  return typeof r === "string" && FAIL_REASONS.has(r) ? (r as FailReason) : "unavailable";
}

function asStatus(v: unknown): AccountStatus | null {
  if (typeof v !== "object" || v === null) return null;
  const o = v as Record<string, unknown>;
  if (typeof o["profile"] !== "string" || typeof o["loggedIn"] !== "boolean") return null;
  const email = typeof o["email"] === "string" ? o["email"] : null;
  const exp = typeof o["loginExpiresAt"] === "string" && !Number.isNaN(Date.parse(o["loginExpiresAt"]!)) ? (o["loginExpiresAt"] as string) : null;
  const harness = typeof o["harness"] === "string" ? o["harness"] : undefined;
  return harness ? { profile: o["profile"], harness, email, loggedIn: o["loggedIn"], loginExpiresAt: exp } : { profile: o["profile"], email, loggedIn: o["loggedIn"], loginExpiresAt: exp };
}

export async function fetchAccountStatus(opts: ClientOptions = {}): Promise<StatusResult> {
  const o = { ...DEFAULTS, ...opts };
  const ch = await open(o.socketPath ?? loginSocketPath(), o.connectTimeoutMs);
  if (!ch) return { ok: false, reason: "not_answering" };
  try {
    ch.send({ op: "status" });
    const line = await ch.next(o.replyTimeoutMs);
    if (line.kind !== "msg" || line.value["event"] !== "status" || !Array.isArray(line.value["accounts"])) return { ok: false, reason: "not_answering" };
    const accounts = line.value["accounts"].map(asStatus).filter((a): a is AccountStatus => a !== null);
    return { ok: true, accounts };
  } finally {
    ch.close();
  }
}

async function startFlow(req: Record<string, unknown>, opts: ClientOptions = {}): Promise<StartResult> {
  const o = { ...DEFAULTS, ...opts };
  const ch = await open(o.socketPath ?? loginSocketPath(), o.connectTimeoutMs);
  if (!ch) return { ok: false, reason: "not_answering" };
  ch.send(req);
  const line = await ch.next(o.replyTimeoutMs);
  if (line.kind === "msg" && line.value["event"] === "failed") {
    ch.close();
    return { ok: false, reason: failReason(line.value) };
  }
  const v = line.kind === "msg" ? line.value : null;
  const isLink = v !== null && v["event"] === "link" && typeof v["url"] === "string" && typeof v["email"] === "string";
  const isKey = v !== null && v["event"] === "key_prompt";
  if (!v || (!isLink && !isKey)) {
    ch.close();
    return { ok: false, reason: "not_answering" };
  }
  const expiresInSec = typeof v["expiresInSec"] === "number" && v["expiresInSec"] > 0 ? v["expiresInSec"] : 600;
  const harness = typeof v["harness"] === "string" ? v["harness"] : undefined;
  const resolvedProfile = typeof v["profile"] === "string" ? v["profile"] : undefined;
  let closed = false;
  const attempt: LoginAttempt = {
    async sendCode(code, op = "code") {
      if (closed) return { kind: "failed", reason: "not_answering" };
      // The helper may have said "expired" and hung up already: that answer is queued, and `next` returns it.
      ch.send(op === "key" ? { op: "key", key: code } : { op: "code", code });
      const reply = await ch.next(o.codeTimeoutMs);
      if (reply.kind !== "msg") return { kind: "failed", reason: "not_answering" };
      const r = reply.value;
      if (r["event"] === "incomplete") return { kind: "incomplete" };
      if (r["event"] === "failed") return { kind: "failed", reason: failReason(r) };
      if (r["event"] === "done") {
        const exp = typeof r["loginExpiresAt"] === "string" ? r["loginExpiresAt"] : null;
        const n = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? Math.floor(x) : 0);
        const doneHarness = typeof r["harness"] === "string" ? r["harness"] : harness;
        return doneHarness
          ? { kind: "done", loginExpiresAt: exp, restarted: n(r["restarted"]), busy: n(r["busy"]), harness: doneHarness }
          : { kind: "done", loginExpiresAt: exp, restarted: n(r["restarted"]), busy: n(r["busy"]) };
      }
      return { kind: "failed", reason: "not_answering" };
    },
    close() {
      closed = true;
      ch.close();
    },
  };
  return {
    ok: true,
    ...(isKey ? { mode: "key" as const } : {}),
    ...(resolvedProfile ? { profile: resolvedProfile } : {}),
    url: isLink ? (v["url"] as string) : "",
    email: isLink ? (v["email"] as string) : "",
    expiresInSec,
    ...(harness ? { harness } : {}),
    attempt,
  };
}

/** Start a login for `profile`. On success the connection stays open until `attempt.close()`. */
export async function startLogin(profile: LoginProfile, opts: ClientOptions = {}): Promise<StartResult> {
  return startFlow({ op: "login", profile }, opts);
}

/** Provision and sign in a new backup account for `harness` (claude, agy, deepseek). */
export async function startAddAccount(harness: string, profile?: string, opts: ClientOptions = {}): Promise<StartResult> {
  return startFlow(profile ? { op: "add", harness, profile } : { op: "add", harness }, opts);
}
