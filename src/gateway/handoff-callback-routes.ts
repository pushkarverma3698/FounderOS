/**
 * founderos-app callback receiver (T-37)
 * ======================================
 * POST /callbacks/founderos-app on the jobs health server. Contract: founderos-app docs/callbacks.md.
 * Exists only with HANDOFF_QUEUE_ENABLED on and the secret set; otherwise it is the same plain 404 as any unknown path.
 *
 *   400  the request body could not be read (client dropped): nothing acted on
 *   401  signature, timestamp window or headers wrong: nothing acted on
 *   200  delivery id already handled (or acted on now): at most one action per id
 *   410  the row is no longer valid (or nothing to do for this payload): the app stops retrying
 *   500  the action failed: the claim is released so the app's retry can act
 */

import type { IncomingMessage, ServerResponse } from "node:http";
import { z } from "zod";
import { handoffCallbackSecret, handoffQueueEnabled } from "../core/config.js";
import { claimDelivery, releaseDelivery } from "../db/handoff-callback-queries.js";
import { logger } from "../infra/logger.js";
import { readBody, TOO_LARGE } from "./apply-api.js";
import { HANDOFF_SOURCE } from "./apply-handoff-queue.js";
import { actOnAnswer, type ActOutcome } from "./handoff-callback-act.js";
import { verifyCallback } from "./handoff-callback-verify.js";

const log = logger.child({ module: "handoff-callback" });

export const CALLBACK_PATH = "/callbacks/founderos-app";
const MAX_BODY = 16 * 1024;

const PayloadSchema = z.object({
  event: z.literal("decision.answered"),
  delivery_id: z.string().min(1),
  source: z.string(),
  external_id: z.string().min(1),
  answer: z.string().min(1),
});

export interface CallbackDeps {
  readonly now: () => number;
  readonly secret: () => string | null;
  readonly claim: (id: string) => Promise<boolean>;
  readonly release: (id: string) => Promise<void>;
  readonly act: (rowId: string, answer: string) => Promise<ActOutcome>;
}

export const defaultCallbackDeps: CallbackDeps = {
  now: Date.now,
  secret: handoffCallbackSecret,
  claim: claimDelivery,
  release: releaseDelivery,
  act: (rowId, answer) => actOnAnswer(rowId, answer),
};

export function isCallbackPath(url: string | undefined): boolean {
  return handoffQueueEnabled() && (url ?? "").split("?")[0] === CALLBACK_PATH;
}

const reply = (res: ServerResponse, status: number): void => void res.writeHead(status, { "content-type": "text/plain" }).end();
const header = (req: IncomingMessage, name: string): string | undefined => {
  const v = req.headers[name];
  return Array.isArray(v) ? v[0] : v;
};

export async function handleHandoffCallback(req: IncomingMessage, res: ServerResponse, deps: CallbackDeps = defaultCallbackDeps): Promise<void> {
  const secret = deps.secret();
  if (req.method !== "POST" || !secret) return reply(res, 404);
  let raw: string | typeof TOO_LARGE;
  try {
    raw = await readBody(req, MAX_BODY);
  } catch {
    // allow-failopen: a dropped request has nothing to act on; letting it reject would exit the jobs bot.
    return reply(res, 400);
  }
  if (raw === TOO_LARGE) return reply(res, 401);
  const deliveryId = header(req, "x-founderos-delivery");
  const ok = verifyCallback(
    secret,
    { timestamp: header(req, "x-founderos-timestamp"), deliveryId, signature: header(req, "x-founderos-signature") },
    raw,
    deps.now(),
  );
  if (!ok || !deliveryId) return reply(res, 401);

  let payload: z.infer<typeof PayloadSchema>;
  try {
    payload = PayloadSchema.parse(JSON.parse(raw));
  } catch {
    // allow-failopen: a signed payload we cannot read has nothing to act on; 410 stops the retries.
    return reply(res, 410);
  }
  if (payload.delivery_id !== deliveryId || payload.source !== HANDOFF_SOURCE) return reply(res, 410);

  try {
    if (!(await deps.claim(deliveryId))) return reply(res, 200);
  } catch (err) {
    log.warn({ err: (err as Error).message }, "callback: delivery claim failed");
    return reply(res, 500);
  }
  let outcome: ActOutcome = "failed";
  try {
    outcome = await deps.act(payload.external_id, payload.answer);
  } catch (err) {
    // allow-failopen: reported as 500 below, claim released, the app retries.
    log.warn({ err: (err as Error).message }, "callback: action threw");
  }
  if (outcome === "failed") {
    await deps.release(deliveryId).catch(() => undefined); // allow-failopen: a held claim only delays the retry's action
    return reply(res, 500);
  }
  log.info({ deliveryId, outcome }, "callback handled");
  return reply(res, outcome === "stale" ? 410 : 200);
}
