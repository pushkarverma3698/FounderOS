/**
 * FounderOS — apply requests from Claude Code, shown to the founder (T-27)
 * ========================================================================
 * Every LOOP_MS: pending apply requests (written by the hub's jobhunt_prepare_apply) that have no Telegram
 * message yet go to the founder's DM with the existing 🚀 Auto-Apply button (`jh:f:<rowId>`). That tap runs
 * the normal prepare flow; the Submit tap on the filled card is the only thing that sends. This loop never
 * fills or sends a form. A request whose role is applied or skipped, or that has expired, is closed.
 */

import type { Api } from "grammy";
import { getApplicationById } from "../db/apply-queries.js";
import {
  listPendingApplyRequests,
  listUndeliveredApplyRequests,
  markApplyRequestDelivered,
  type ApplyRequestRow,
} from "../db/apply-request-queries.js";
import { resolveInterrupt } from "../db/queries.js";
import type { JobApplication } from "../db/schema.js";
import { TENANT } from "../core/config.js";
import { childLogger } from "../infra/logger.js";
import { packetKeyboard } from "./jobhunt-buttons.js";
import { safeHtml } from "./safe-html.js";

const log = childLogger({ module: "gateway:apply-request" });

export const REQUEST_LOOP_MS = 30_000;

export interface DeliveryDeps {
  readonly now: () => Date;
  readonly undelivered: () => Promise<ApplyRequestRow[]>;
  readonly pending: () => Promise<ApplyRequestRow[]>;
  readonly rowById: (id: string) => Promise<JobApplication | null>;
  readonly send: (html: string, keyboard: ReturnType<typeof packetKeyboard>) => Promise<number>;
  readonly delivered: (interruptId: string, messageId: number) => Promise<void>;
  readonly expire: (interruptId: string) => Promise<void>;
  /** Request ids whose card was sent in this process; guards a re-send when `delivered` fails after a good send. */
  readonly sentIds: Set<string>;
}

const rowIdOf = (r: ApplyRequestRow): string => r.thread_id.slice("jobhunt-apply:".length);

export function requestText(row: Pick<JobApplication, "company" | "title">): string {
  return (
    `🤝 Claude Code asked to apply: <b>${safeHtml(row.company)}</b> — ${safeHtml(row.title)}\n` +
    "Nothing is filled or sent yet. Tap Auto-Apply to fill the form; it is sent only when you tap Submit on the card."
  );
}

/** One pass. Closes stale requests first, then shows each new one once. */
export async function deliverApplyRequests(deps: DeliveryDeps): Promise<void> {
  const now = deps.now().getTime();
  for (const req of await deps.pending()) {
    const row = await deps.rowById(rowIdOf(req));
    if (!row || row.applied_at || row.skipped_at || req.expires_at.getTime() <= now) await deps.expire(req.interrupt_id);
  }
  for (const req of await deps.undelivered()) {
    const row = await deps.rowById(rowIdOf(req));
    if (!row || row.applied_at || row.skipped_at || req.expires_at.getTime() <= now) continue; // closed above on the next pass
    let mid: number;
    if (deps.sentIds.has(req.interrupt_id)) continue; // card is already in the DM; only the message-id write failed earlier
    try {
      mid = await deps.send(requestText(row), packetKeyboard(row.id, row.url ?? "", true));
    } catch (err) {
      // allow-failopen: a failed send leaves the request undelivered, so the next pass retries; one bad request must not block the rest.
      log.warn({ rowId: row.id, err: String(err) }, "Apply request could not be shown");
      continue;
    }
    deps.sentIds.add(req.interrupt_id);
    try {
      await deps.delivered(req.interrupt_id, mid);
    } catch (err) {
      // allow-failopen: the card is already sent and remembered in sentIds, so the next pass must not re-send it; only the message-id record is lost.
      log.error({ rowId: row.id, err: String(err) }, "Apply request shown but its message id was not saved");
    }
  }
}

function liveDeps(api: Api, chatId: string): DeliveryDeps {
  return {
    sentIds: new Set<string>(),
    now: () => new Date(),
    undelivered: listUndeliveredApplyRequests,
    pending: listPendingApplyRequests,
    rowById: (id) => getApplicationById(id, TENANT),
    send: async (html, keyboard) => (await api.sendMessage(chatId, html, { parse_mode: "HTML", reply_markup: keyboard })).message_id,
    delivered: markApplyRequestDelivered,
    expire: async (id) => void (await resolveInterrupt(id, "expired")),
  };
}

let timer: NodeJS.Timeout | undefined;
let running = false;

export function startApplyRequestLoop(api: Api, ownerUserId: string | null): void {
  if (ownerUserId === null) {
    log.warn("No founder user id: apply requests are off");
    return;
  }
  const deps = liveDeps(api, ownerUserId);
  const tick = (): void => {
    if (running) return;
    running = true;
    deliverApplyRequests(deps)
      .catch((err: unknown) => {
        // allow-failopen: logged as an error; the next pass tries again and a bad pass must not stop the jobs bot.
        log.error({ err: String(err) }, "Apply request pass failed");
      })
      .finally(() => { running = false; });
  };
  tick();
  timer = setInterval(tick, REQUEST_LOOP_MS);
}

export function stopApplyRequestLoop(): void {
  if (timer) clearInterval(timer);
  timer = undefined;
}
