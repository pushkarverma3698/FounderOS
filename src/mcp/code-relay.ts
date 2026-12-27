/**
 * FounderOS hub — wait_for_code (T-30)
 * ====================================
 * Hands one one-time login code, from the founder's Gmail or from an SMS his phone pushed, to a
 * session that is stuck at a login. Off unless CODE_RELAY_ENABLED=1, and only in hub scope "all".
 *
 * A code is a secret: held in memory only (code-relay-core.ts), handed out once, never logged,
 * never in a card, a brain row or a tool error. Banks, UPI, wallets, government services and the
 * Google and Anthropic accounts are refused. Every hand-out first sends the founder a notice
 * (source and target, never the code); if the notice cannot be sent, no code is returned.
 * Prefer TOTP or a passkey wherever the service offers one.
 */

import { timingSafeEqual, createHash } from "node:crypto";
import { logger } from "../infra/logger.js";
import { formatError, formatResult, type McpToolResult } from "./brain-tools.js";
import { listGoogleMailboxes } from "../infra/google-mailboxes.js";
import { gwsReadEmails } from "../infra/providers/google-gws.js";
import { MAX_CODE_AGE_MS, PhoneInbox, UsedCodes, denyReason, extractCode, type HeldCode } from "./code-relay-core.js";

const log = logger.child({ module: "code-relay" });

export function codeRelayEnabled(scope: string, env: Record<string, string | undefined> = process.env): boolean {
  return scope === "all" && env["CODE_RELAY_ENABLED"]?.trim() === "1";
}

export const CODE_RELAY_TOOLS = [
  {
    name: "wait_for_code",
    description:
      "Wait up to 60 s for a one-time login code the founder's Gmail or phone received for `service`, and return it once. " +
      "Refuses banks, UPI, wallets, government services and Google or Anthropic accounts. Each use sends the founder a notice. " +
      "Use only for a login you were asked to do; prefer TOTP or a passkey where the service offers one.",
    inputSchema: {
      type: "object",
      properties: {
        service: { type: "string", description: "The service the code is for, e.g. 'Notion' (matched in the mail or SMS)." },
        minutes: { type: "number", description: "Accept a code received in the last 1-10 minutes (default 5)." },
      },
      required: ["service"],
    },
  },
];

export interface CodeRelayDeps {
  /** Full-body Gmail search over every account (the hub's Gmail reader). Returns the formatted list, or null on failure. */
  readMail: (query: string) => Promise<string | null>;
  inbox: PhoneInbox;
  used: UsedCodes;
  now: () => number;
  sleep: (ms: number) => Promise<void>;
  /** Tells the founder a code was handed out. Throws when it cannot. */
  notify: (html: string) => Promise<void>;
  waitMs: number;
  pollMs: number;
}

const clock = () => Date.now();
export const sharedInbox = new PhoneInbox(clock);
export const sharedUsed = new UsedCodes(clock);

const silent = async (): Promise<void> => {};

const defaultDeps: CodeRelayDeps = {
  readMail: async (query) => {
    const parts = await Promise.all(
      listGoogleMailboxes().map((account_key) => gwsReadEmails({ query, max_results: 5, full_body: true, account_key }, 30_000, silent)),
    );
    const ok = parts.filter((r) => r.success).map((r) => String(r.data));
    return ok.length ? ok.join("\n\n") : null;
  },
  inbox: sharedInbox,
  used: sharedUsed,
  now: clock,
  sleep: (ms) => new Promise((r) => setTimeout(r, ms)),
  notify: async (html) => {
    const { sendToChat } = await import("../infra/telegram-send.js");
    await sendToChat(html, "HTML");
  },
  waitMs: 60_000,
  pollMs: 3_000,
};

const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** The service as typed, trimmed to a safe search term. */
function cleanService(raw: unknown): string {
  return String(raw ?? "").replace(/[^\p{L}\p{N} ._-]/gu, "").trim().slice(0, 40);
}

/** Codes in a gmail_search result: one per message, newest first, deny list applied per sender. */
function codesFromMail(text: string, service: string, used: UsedCodes, now: number): HeldCode[] {
  const out: HeldCode[] = [];
  for (const block of text.split(/\n\n(?=\d+\. From:)/)) {
    const from = /From:\s*([^\n·]*)/.exec(block)?.[1]?.trim() ?? "";
    const subject = /Subject:\s*([^\n]*)/.exec(block)?.[1] ?? "";
    if (denyReason(service, from, `${subject}\n${block}`)) continue;
    const code = extractCode(`${subject}\n${block.replace(/^[^\n]*\n[^\n]*\n?/, "")}`);
    if (code && !used.has(code)) out.push({ source: "gmail", code, receivedAt: now, context: "" });
  }
  return out;
}

async function findCode(service: string, minutes: number, d: CodeRelayDeps): Promise<HeldCode | null> {
  const t = d.now();
  const after = Math.floor((t - minutes * 60_000) / 1000);
  const text = await d.readMail(`after:${after} "${service}"`);
  if (text) {
    const hit = codesFromMail(text, service, d.used, t)[0];
    if (hit) return hit;
  }
  return d.inbox.find(service, minutes * 60_000, d.used);
}

export async function callCodeRelayTool(
  name: string,
  args: Record<string, unknown>,
  deps: Partial<CodeRelayDeps> = {},
): Promise<McpToolResult | null> {
  if (name !== "wait_for_code") return null;
  const d: CodeRelayDeps = { ...defaultDeps, ...deps };
  const service = cleanService(args["service"]);
  if (!service) return formatError("wait_for_code needs a service name.");
  const n = Number(args["minutes"]);
  const minutes = Number.isFinite(n) ? Math.min(MAX_CODE_AGE_MS / 60_000, Math.max(1, Math.floor(n))) : 5;

  const denied = denyReason(service);
  if (denied) {
    log.warn({ service }, "code-relay: refused");
    return formatError(`Refused: ${denied}. The founder has to enter this one himself.`);
  }

  const deadline = d.now() + d.waitMs;
  for (;;) {
    let found: HeldCode | null = null;
    try {
      found = await findCode(service, minutes, d);
    } catch (err) {
      // allow-failopen: a failed mail read must not stop the phone source or the next poll
      log.warn({ service, err: err instanceof Error ? err.message : "read failed" }, "code-relay: mail read failed");
    }
    // Reserve before any await: a second caller that found the same code loses here and keeps polling.
    if (found && d.used.reserve(found.code)) {
      try {
        await d.notify(`Code relay: handed a one-time code from <b>${found.source}</b> to a Claude session for <b>${escapeHtml(service)}</b>.`);
      } catch {
        d.used.release(found.code);
        log.error({ service, source: found.source }, "code-relay: notice failed, code withheld");
        return formatError("Could not send the founder the usage notice, so no code was released. Try again later.");
      }
      if (found.source === "phone") d.inbox.remove(found.code);
      log.info({ service, source: found.source }, "code-relay: code handed out");
      return formatResult(found.code);
    }
    if (d.now() + d.pollMs > deadline) break;
    await d.sleep(d.pollMs);
  }
  log.info({ service }, "code-relay: no code arrived");
  return formatError(`No code for "${service}" arrived within ${Math.round(d.waitMs / 1000)} s.`);
}

const digest = (s: string) => createHash("sha256").update(s, "utf8").digest();

/** Phone macro push: shared secret in `x-relay-secret`, constant-time compare. Returns the HTTP status. */
export function handlePhoneSms(
  secretHeader: string | undefined,
  body: string,
  env: Record<string, string | undefined> = process.env,
  inbox: PhoneInbox = sharedInbox,
): number {
  const secret = env["CODE_RELAY_PHONE_SECRET"]?.trim() ?? "";
  if (env["CODE_RELAY_ENABLED"]?.trim() !== "1" || secret.length < 32) return 404;
  if (!secretHeader || !timingSafeEqual(digest(secretHeader), digest(secret))) return 401;
  let text = body;
  try {
    const parsed = JSON.parse(body) as { text?: unknown };
    if (typeof parsed.text === "string") text = parsed.text;
  } catch {
    // allow-failopen: a plain-text body is the macro's fallback format
  }
  const r = inbox.push(text.slice(0, 2000));
  return r === true ? 204 : 422;
}
