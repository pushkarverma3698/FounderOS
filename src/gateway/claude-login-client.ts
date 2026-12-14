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

import { connect, type Socket } from "node:net";

export const LOGIN_PROFILES = ["main", "alt", "alt2"] as const;
export type LoginProfile = (typeof LOGIN_PROFILES)[number];

export type FailReason =
  | "bad_request"
  | "busy"
  | "unavailable"
  | "rejected"
  | "wrong_account"
  | "expired"
  | "not_saved"
  /** The helper is missing, refused, silent, closed early or sent nonsense. */
  | "not_answering";

export interface AccountStatus {
  readonly profile: string;
  readonly email: string | null;
  readonly loggedIn: boolean;
  readonly loginExpiresAt: string | null;
}

export type CodeResult =
  | { readonly kind: "incomplete" }
  | { readonly kind: "done"; readonly loginExpiresAt: string | null; readonly restarted: number; readonly busy: number }
  | { readonly kind: "failed"; readonly reason: FailReason };

export interface LoginAttempt {
  /** Send the pasted code and wait for the helper's answer. `incomplete` leaves the attempt open. */
  sendCode(code: string): Promise<CodeResult>;
  /** Cancel (or finish with) the attempt: the helper kills the login when the connection closes. */
  close(): void;
}

export type StatusResult = { readonly ok: true; readonly accounts: AccountStatus[] } | { readonly ok: false; readonly reason: FailReason };
export type StartResult =
  | { readonly ok: true; readonly url: string; readonly email: string; readonly expiresInSec: number; readonly attempt: LoginAttempt }
  | { readonly ok: false; readonly reason: FailReason };

export interface ClientOptions {
  readonly socketPath?: string;
  readonly connectTimeoutMs?: number;
  /** Wait for the status answer and for the link (the helper starts a login first). */
  readonly replyTimeoutMs?: number;
  /** Wait for the verdict on a code: the helper checks it, saves it and restarts sessions. */
  readonly codeTimeoutMs?: number;
}

const MAX_LINE_BYTES = 8 * 1024;
const DEFAULTS = { connectTimeoutMs: 5_000, replyTimeoutMs: 30_000, codeTimeoutMs: 90_000 } as const;
const FAIL_REASONS: ReadonlySet<string> = new Set(["bad_request", "busy", "unavailable", "rejected", "wrong_account", "expired", "not_saved"]);

export function loginSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  return env["CLAUDE_LOGIN_SOCKET"]?.trim() || "/run/claude-login.sock";
}

type Line = { readonly kind: "msg"; readonly value: Record<string, unknown> } | { readonly kind: "closed" } | { readonly kind: "timeout" } | { readonly kind: "bad" };

/** A connected socket read as lines. Chunks may split a line anywhere; a line may span chunks. */
class Channel {
  private buf = "";
  private readonly queue: Line[] = [];
  private waiter: ((l: Line) => void) | null = null;
  private ended = false;

  constructor(private readonly sock: Socket) {
    sock.setEncoding("utf8");
    sock.on("data", (chunk: string) => this.feed(chunk));
    sock.on("close", () => this.end());
    // allow-failopen: a socket error is reported as the connection closing; `next` turns that into a typed result.
    sock.on("error", () => this.end());
  }

  private push(l: Line): void {
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      w(l);
    } else this.queue.push(l);
  }

  private feed(chunk: string): void {
    if (this.ended) return;
    this.buf += chunk;
    for (let nl = this.buf.indexOf("\n"); nl >= 0; nl = this.buf.indexOf("\n")) {
      const raw = this.buf.slice(0, nl).trim();
      this.buf = this.buf.slice(nl + 1);
      if (raw) this.push(parseLine(raw));
    }
    if (Buffer.byteLength(this.buf) > MAX_LINE_BYTES) {
      this.push({ kind: "bad" });
      this.close();
    }
  }

  private end(): void {
    if (this.ended) return;
    this.ended = true;
    this.push({ kind: "closed" });
  }

  /** The next line, `closed` once the peer is gone (queued lines come first), or `timeout`. */
  next(timeoutMs: number): Promise<Line> {
    const queued = this.queue.shift();
    if (queued) return Promise.resolve(queued);
    if (this.ended) return Promise.resolve({ kind: "closed" });
    return new Promise<Line>((resolve) => {
      const timer = setTimeout(() => {
        this.waiter = null;
        resolve({ kind: "timeout" });
      }, timeoutMs);
      this.waiter = (l) => {
        clearTimeout(timer);
        resolve(l);
      };
    });
  }

  send(obj: object): boolean {
    if (this.ended || this.sock.destroyed) return false;
    this.sock.write(`${JSON.stringify(obj)}\n`);
    return true;
  }

  close(): void {
    this.sock.destroy();
  }
}

function parseLine(raw: string): Line {
  try {
    const v: unknown = JSON.parse(raw);
    if (typeof v === "object" && v !== null && !Array.isArray(v)) return { kind: "msg", value: v as Record<string, unknown> };
  } catch {
    // allow-failopen: an unparseable line is returned as `bad`, which every caller turns into "not answering".
  }
  return { kind: "bad" };
}

/** Connect, or null when the socket is missing, refused or too slow. */
function open(path: string, timeoutMs: number): Promise<Channel | null> {
  return new Promise((resolve) => {
    const sock = connect(path);
    let settled = false;
    const finish = (ch: Channel | null): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (!ch) sock.destroy();
      resolve(ch);
    };
    const timer = setTimeout(() => finish(null), timeoutMs);
    sock.once("connect", () => finish(new Channel(sock)));
    // allow-failopen: ENOENT and ECONNREFUSED are the "helper not installed or not running" answer, returned as null.
    sock.once("error", () => finish(null));
  });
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
  return { profile: o["profile"], email, loggedIn: o["loggedIn"], loginExpiresAt: exp };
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

/** Start a login for `profile`. On success the connection stays open until `attempt.close()`. */
export async function startLogin(profile: LoginProfile, opts: ClientOptions = {}): Promise<StartResult> {
  const o = { ...DEFAULTS, ...opts };
  const ch = await open(o.socketPath ?? loginSocketPath(), o.connectTimeoutMs);
  if (!ch) return { ok: false, reason: "not_answering" };
  ch.send({ op: "login", profile });
  const line = await ch.next(o.replyTimeoutMs);
  if (line.kind === "msg" && line.value["event"] === "failed") {
    ch.close();
    return { ok: false, reason: failReason(line.value) };
  }
  const v = line.kind === "msg" ? line.value : null;
  if (!v || v["event"] !== "link" || typeof v["url"] !== "string" || typeof v["email"] !== "string") {
    ch.close();
    return { ok: false, reason: "not_answering" };
  }
  const expiresInSec = typeof v["expiresInSec"] === "number" && v["expiresInSec"] > 0 ? v["expiresInSec"] : 600;
  let closed = false;
  const attempt: LoginAttempt = {
    async sendCode(code) {
      if (closed) return { kind: "failed", reason: "not_answering" };
      // The helper may have said "expired" and hung up already: that answer is queued, and `next` returns it.
      ch.send({ op: "code", code });
      const reply = await ch.next(o.codeTimeoutMs);
      if (reply.kind !== "msg") return { kind: "failed", reason: "not_answering" };
      const r = reply.value;
      if (r["event"] === "incomplete") return { kind: "incomplete" };
      if (r["event"] === "failed") return { kind: "failed", reason: failReason(r) };
      if (r["event"] === "done") {
        const exp = typeof r["loginExpiresAt"] === "string" ? r["loginExpiresAt"] : null;
        const n = (x: unknown): number => (typeof x === "number" && Number.isFinite(x) && x >= 0 ? Math.floor(x) : 0);
        return { kind: "done", loginExpiresAt: exp, restarted: n(r["restarted"]), busy: n(r["busy"]) };
      }
      return { kind: "failed", reason: "not_answering" };
    },
    close() {
      closed = true;
      ch.close();
    },
  };
  return { ok: true, url: v["url"], email: v["email"], expiresInSec, attempt };
}
