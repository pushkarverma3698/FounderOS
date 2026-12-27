/**
 * FounderOS — hitl_approvals reads for the founderos-ui routes (T-74)
 * ===================================================================
 * Reads only. Resolving a row stays in queries.ts `resolveInterrupt`, which is conditional on status = pending,
 * so two concurrent decisions cannot both win.
 */

import { and, asc, eq, gt } from "drizzle-orm";
import { getDb } from "./client.js";
import { hitlApprovals } from "./schema.js";

export type HitlRow = typeof hitlApprovals.$inferSelect;

export async function getHitlById(id: string): Promise<HitlRow | null> {
  const [row] = await getDb().select().from(hitlApprovals).where(eq(hitlApprovals.interrupt_id, id)).limit(1);
  return row ?? null;
}

/** Pending rows that have not expired, oldest first. */
export async function listLivePendingHitl(now: Date): Promise<HitlRow[]> {
  return getDb()
    .select()
    .from(hitlApprovals)
    .where(and(eq(hitlApprovals.status, "pending"), gt(hitlApprovals.expires_at, now)))
    .orderBy(asc(hitlApprovals.created_at))
    .limit(100);
}
