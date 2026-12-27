/**
 * FounderOS - handoff_callback_deliveries (Drizzle schema)
 * ========================================================
 * Migration: drizzle/0050_handoff_callbacks.sql. Re-exported from src/db/schema.ts (one line) so
 * tests/unit/db/schema-migration-parity.test.ts sees the table. Own file because schema.ts is over the line budget.
 *
 * One row per founderos-app callback delivery id already acted on (T-37). The primary key makes "act once" a
 * database fact, not a race between two retries.
 */

import { pgSchema, text, timestamp } from "drizzle-orm/pg-core";

const agents = pgSchema("agents");

export const handoffCallbackDeliveries = agents.table("handoff_callback_deliveries", {
  delivery_id: text("delivery_id").primaryKey(),
  created_at: timestamp("created_at", { withTimezone: true }).notNull().defaultNow(),
});
