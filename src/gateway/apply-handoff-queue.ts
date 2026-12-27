/**
 * Hand-off to the founderos-app queue (T-37)
 * ==========================================
 * With HANDOFF_QUEUE_ENABLED on, a hand-off is posted as one decision (employer, role, what is missing, two
 * options, risk_class send) instead of its own Telegram message. The callback (handoff-callback-routes.ts) acts
 * on the answer. Any failure to post returns false and the caller sends today's message: a hand-off is never lost.
 * The row id is the external id; the snapshot saved by apply-handoff-card.ts is what the callback re-checks.
 */

import { handoffCallbackSecret, handoffQueueConfig, handoffQueueEnabled } from "../core/config.js";
import { childLogger } from "../infra/logger.js";
import { postDecision, type DecisionPost } from "../infra/providers/founderos-app.js";

const log = childLogger({ module: "gateway:apply-handoff-queue" });

export const HANDOFF_SOURCE = "jobhunt";
export const OPT_COPY = "Copy answers";
export const OPT_SKIP = "Skip";
const EXPIRES_MS = 72 * 60 * 60 * 1000;

/** Plain words only: the app refuses links and ids, and caps lengths (title 60, reason 200). */
const plain = (s: string, max: number): string => {
  const t = s.replace(/https?:\/\/\S+/gi, "").replace(/[\w-]{24,}/g, "").replace(/\s+/g, " ").trim();
  return t.length <= max ? t : `${t.slice(0, max - 1).trimEnd()}…`;
};

export function buildHandoffDecision(row: { rowId: string; company: string; title: string }, reason: string, nowMs: number): DecisionPost {
  return {
    source: HANDOFF_SOURCE,
    external_id: row.rowId,
    title: plain(`${row.company}: ${row.title}`, 60),
    reason: plain(`Missing: ${reason}`, 200),
    options: [OPT_COPY, OPT_SKIP],
    default_option: OPT_SKIP,
    risk_class: "send",
    expires_at: new Date(nowMs + EXPIRES_MS).toISOString(),
  };
}

/** True when the app took the hand-off (the Telegram message must then be skipped). Always false with the flag off. */
export async function postHandoffToQueue(
  row: { rowId: string; company: string; title: string },
  reason: string,
  deps: { readonly post?: typeof postDecision; readonly now?: () => number } = {},
): Promise<boolean> {
  if (!handoffQueueEnabled()) return false;
  const cfg = handoffQueueConfig();
  if (!cfg) {
    log.warn("hand-off queue is on but FOUNDEROS_APP_URL or FOUNDEROS_APP_TOKEN is missing or not https");
    return false;
  }
  // Without the secret the callback route is a 404, so an answer in the app would never be acted on (T-39).
  if (!handoffCallbackSecret()) {
    log.warn("hand-off queue is on but FOUNDEROS_APP_CALLBACK_SECRET is missing or under 32 chars");
    return false;
  }
  const res = await (deps.post ?? postDecision)(cfg, buildHandoffDecision(row, reason, (deps.now ?? Date.now)()));
  if (!res.ok) log.warn({ rowId: row.rowId, reason: res.reason }, "hand-off not posted to the app; sending the Telegram card");
  return res.ok;
}
