/**
 * FounderOS - hand-off callback de-duplication (T-37)
 * Claim a delivery id before acting; release it when the action failed so the app's retry can try again.
 */

import { eq } from "drizzle-orm";
import { getDb } from "./client.js";
import { handoffCallbackDeliveries } from "./schema.js";

/** True when this call won the id (act now); false when an earlier delivery already holds it (do nothing). */
export async function claimDelivery(deliveryId: string): Promise<boolean> {
  const rows = await getDb()
    .insert(handoffCallbackDeliveries)
    .values({ delivery_id: deliveryId })
    .onConflictDoNothing()
    .returning({ id: handoffCallbackDeliveries.delivery_id });
  return rows.length > 0;
}

export async function releaseDelivery(deliveryId: string): Promise<void> {
  await getDb().delete(handoffCallbackDeliveries).where(eq(handoffCallbackDeliveries.delivery_id, deliveryId));
}
