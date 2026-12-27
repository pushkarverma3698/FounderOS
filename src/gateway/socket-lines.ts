/**
 * FounderOS — one JSON-lines request over a Unix socket
 * =====================================================
 * The transport shared by the server's sign-in helpers (claude-login-client.ts, github-login-client.ts):
 * one connection carries one request, one JSON object per line, UTF-8, at most 8 KB a line. Every failure
 * is a typed value (`closed`, `timeout`, `bad`, or a null channel): a missing, silent or half-dead helper
 * is an expected state, so nothing here throws, hangs or logs.
 */

import { connect, type Socket } from "node:net";

/** The longest line a helper may send; a longer one ends the connection as `bad`. */
export const MAX_LINE_BYTES = 8 * 1024;

export type Line = { readonly kind: "msg"; readonly value: Record<string, unknown> } | { readonly kind: "closed" } | { readonly kind: "timeout" } | { readonly kind: "bad" };

/** A connected socket read as lines. Chunks may split a line anywhere; a line may span chunks. */
export class Channel {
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
export function openLineChannel(path: string, timeoutMs: number): Promise<Channel | null> {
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
