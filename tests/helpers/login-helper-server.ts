/** A stand-in for the server's sign-in helper: a real node:net server on a temp Unix socket. */
import { createServer, type Server, type Socket } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export interface Conn {
  readonly sock: Socket;
  send(obj: object): void;
  /** Write raw bytes (to split a JSON line across chunks). */
  raw(text: string): void;
  closed: boolean;
}
export type OnLine = (req: Record<string, unknown>, conn: Conn) => void;

export interface FakeHelper {
  readonly path: string;
  readonly conns: Conn[];
  stop(): Promise<void>;
}

export async function startFakeHelper(onLine: OnLine): Promise<FakeHelper> {
  const dir = mkdtempSync(join(tmpdir(), "cl-"));
  const path = join(dir, "s.sock");
  const conns: Conn[] = [];
  const server: Server = createServer((sock) => {
    const conn: Conn = { sock, closed: false, send: (o) => void sock.write(`${JSON.stringify(o)}\n`), raw: (t) => void sock.write(t) };
    conns.push(conn);
    let buf = "";
    sock.on("data", (d) => {
      buf += d.toString("utf8");
      for (let i = buf.indexOf("\n"); i >= 0; i = buf.indexOf("\n")) {
        const line = buf.slice(0, i);
        buf = buf.slice(i + 1);
        onLine(JSON.parse(line) as Record<string, unknown>, conn);
      }
    });
    sock.on("close", () => (conn.closed = true));
    sock.on("error", () => (conn.closed = true));
  });
  await new Promise<void>((r) => server.listen(path, r));
  return {
    path,
    conns,
    stop: async () => {
      for (const c of conns) c.sock.destroy();
      await new Promise<void>((r) => server.close(() => r()));
      rmSync(dir, { recursive: true, force: true });
    },
  };
}

export const LINK = { event: "link", url: "https://claude.ai/oauth/authorize?x=1", email: "me@example.test", expiresInSec: 600 } as const;
