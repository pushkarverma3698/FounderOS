/**
 * FounderOS — apply requests (hitl_approvals rows with thread `jobhunt-apply:<rowId>`)
 * ====================================================================================
 * An apply request is a pending hitl_approvals row: "Claude Code asked to apply to this role". The hub writes
 * it (DB row first), the jobs bot delivers it to the founder's DM and the existing Auto-Apply flow takes over.
 * Nothing here sends anything. Kept out of queries.ts for its line budget.
 */

import { and, eq, isNull, like } from "drizzle-orm";
import { getDb } from "./client.js";
import { hitlApprovals } from "./schema.js";

export const APPLY_REQUEST_PREFIX = "jobhunt-apply:";

export type ApplyRequestRow = typeof hitlApprovals.$inferSelect;

/** Pending requests the bot has not shown the founder yet. */
export async function listUndeliveredApplyRequests(): Promise<ApplyRequestRow[]> {
  return getDb()
    .select()
    .from(hitlApprovals)
    .where(and(like(hitlApprovals.thread_id, `${APPLY_REQUEST_PREFIX}%`), eq(hitlApprovals.status, "pending"), isNull(hitlApprovals.telegram_msg_id)));
}

/** Pending requests already shown, to close once the role is applied, skipped or the request is old. */
export async function listPendingApplyRequests(): Promise<ApplyRequestRow[]> {
  return getDb()
    .select()
    .from(hitlApprovals)
    .where(and(like(hitlApprovals.thread_id, `${APPLY_REQUEST_PREFIX}%`), eq(hitlApprovals.status, "pending")));
}

export async function markApplyRequestDelivered(interruptId: string, messageId: number): Promise<void> {
  await getDb().update(hitlApprovals).set({ telegram_msg_id: messageId }).where(eq(hitlApprovals.interrupt_id, interruptId));
}
