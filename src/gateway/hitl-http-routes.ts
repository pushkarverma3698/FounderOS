/**
 * founderos-ui HITL routes (T-74)
 * ===============================
 *   GET  /api/hitl/pending        pending, unexpired rows: id, summary, draft preview, expires_at. Nothing else.
 *   POST /api/hitl/<interrupt_id> {"decision":"approve"|"reject"}
 *
 * Exists only when FOUNDEROS_UI_TOKEN is set (32+ chars); otherwise every path is the same plain 404 as an unknown
 * one. Bearer compared in constant time. Served on the loopback health server.
 *
 *   401 bad or missing token · 400 bad id or body · 404 unknown row · 410 expired · 409 already decided
 *   200 {"status":"approved"|"rejected"}
 *
 * Approve is the Auto-Apply tap: the row is claimed first by `resolveInterrupt` (conditional on status = pending, so
 * the second of two calls gets 409 and does nothing), then the same `prepareRow` the `jh:f:` tap runs fills the form.
 * Nothing is sent: Submit stays his tap, with its idempotency key and audit row (apply-submit.ts).
 */

import { timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { env, hitlUiToken, TENANT } from "../core/config.js";
import { getApplicationById } from "../db/apply-queries.js";
import { APPLY_REQUEST_PREFIX } from "../db/apply-request-queries.js";
import { getHitlById, listLivePendingHitl, type HitlRow } from "../db/hitl-http-queries.js";
import { resolveInterrupt } from "../db/queries.js";
import { logger } from "../infra/logger.js";
import { getProfile } from "../tools/jobhunt/profile-config.js";
import { readBody, TOO_LARGE } from "./apply-api.js";
import { prepareRow } from "./apply-prepare.js";
import { botSender } from "./apply-session.js";

const log = logger.child({ module: "hitl-http" });
const PREFIX = "/api/hitl/";
const MAX_BODY = 4 * 1024;
const PREVIEW_CHARS = 400;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const BodySchema = z.object({ decision: z.enum(["approve", "reject"]) }).strict();

export interface HitlDeps {
  readonly now: () => Date;
  readonly token: () => string | null;
  readonly get: (id: string) => Promise<HitlRow | null>;
  readonly list: (now: Date) => Promise<HitlRow[]>;
  readonly resolve: (id: string, status: "approved" | "rejected" | "expired") => Promise<boolean>;
  /** What an approval does once the row is claimed. Throws on failure. */
  readonly onApprove: (row: HitlRow) => Promise<void>;
}

/** The Auto-Apply tap's own prepare, run for the claimed request. Other rows have no side effect to run. */
export async function runApprovedRow(row: HitlRow): Promise<void> {
  if (!row.thread_id.startsWith(APPLY_REQUEST_PREFIX)) return;
  const chat = env.TELEGRAM_OWNER_USER_ID?.trim() || null;
  const app = await getApplicationById(row.thread_id.slice(APPLY_REQUEST_PREFIX.length), TENANT);
  if (!app || !chat) throw new Error("role or founder chat missing");
  const result = await prepareRow(app, getProfile(app.profile_id), chat, botSender(chat));
  if (result.kind !== "started") log.info({ id: row.interrupt_id, reason: result.reason }, "approved request did not start a fill");
}

export const defaultHitlDeps: HitlDeps = {
  now: () => new Date(),
  token: hitlUiToken,
  get: getHitlById,
  list: listLivePendingHitl,
  resolve: (id, status) => resolveInterrupt(id, status),
  onApprove: runApprovedRow,
};

export const isHitlPath = (url: string | undefined): boolean => (url ?? "").split("?")[0]?.startsWith(PREFIX) === true && hitlUiToken() !== null;

const send = (res: ServerResponse, status: number, body?: unknown): void => {
  if (body === undefined) void res.writeHead(status).end();
  else void res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(body));
};

function authorized(req: IncomingMessage, token: string): boolean {
  const h = req.headers["authorization"];
  const m = /^Bearer (.+)$/.exec(Array.isArray(h) ? (h[0] ?? "") : (h ?? ""));
  if (!m?.[1]) return false;
  const given = Buffer.from(m[1]);
  const want = Buffer.from(token);
  return given.length === want.length && timingSafeEqual(given, want);
}

/** id, summary, preview of the draft, expiry. callback_data is parsed for display only and never returned whole. */
export function toPending(row: HitlRow): { id: string; summary: string; preview: string; expires_at: string } {
  let obj: Record<string, unknown> = {};
  try {
    const v: unknown = JSON.parse(row.callback_data ?? "{}");
    if (v && typeof v === "object") obj = v as Record<string, unknown>;
  } catch {
    // allow-failopen: a row whose payload is not JSON is still listed, with an empty summary.
  }
  const str = (k: string): string => (typeof obj[k] === "string" ? (obj[k] as string) : "");
  const summary = str("summary") || [str("company"), str("title")].filter(Boolean).join(" · ") || str("action");
  const preview = str("preview") || str("draft") || [str("company"), str("title")].filter(Boolean).join(" · ");
  return { id: row.interrupt_id, summary: summary.slice(0, PREVIEW_CHARS), preview: preview.slice(0, PREVIEW_CHARS), expires_at: row.expires_at.toISOString() };
}

export async function handleHitlRequest(req: IncomingMessage, res: ServerResponse, deps: HitlDeps = defaultHitlDeps): Promise<void> {
  const token = deps.token();
  if (!token) return send(res, 404);
  if (!authorized(req, token)) return send(res, 401);
  const path = (req.url ?? "").split("?")[0] ?? "";
  if (req.method === "GET" && path === `${PREFIX}pending`) {
    return send(res, 200, { pending: (await deps.list(deps.now())).map(toPending) });
  }
  const id = path.slice(PREFIX.length);
  if (req.method !== "POST" || !UUID.test(id)) return send(res, req.method === "POST" ? 400 : 404);

  let body: z.infer<typeof BodySchema>;
  try {
    const raw = await readBody(req, MAX_BODY);
    if (raw === TOO_LARGE) return send(res, 400);
    body = BodySchema.parse(JSON.parse(raw));
  } catch {
    // allow-failopen: an unreadable body has nothing to act on; 400 is the whole answer.
    return send(res, 400);
  }

  const row = await deps.get(id);
  if (!row) return send(res, 404);
  if (row.status !== "pending") return send(res, 409, { status: row.status });
  if (row.expires_at.getTime() <= deps.now().getTime()) {
    await deps.resolve(id, "expired");
    return send(res, 410);
  }
  const status = body.decision === "approve" ? "approved" : "rejected";
  if (!(await deps.resolve(id, status))) return send(res, 409); // lost the race: the other call owns the side effect
  if (status === "approved") {
    try {
      await deps.onApprove(row);
    } catch (err) {
      // allow-failopen: the decision is recorded; the failed fill is logged and he can tap Auto-Apply in the DM.
      log.warn({ id, err: (err as Error).message }, "approved, but the fill did not start");
    }
  }
  log.info({ id, status }, "hitl decided over http");
  return send(res, 200, { status });
}
