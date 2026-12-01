/**
 * Apply request: Claude Code asks, the founder decides (T-27)
 * ===========================================================
 * The hub's prepare-apply tool calls `requestApply`. It writes one pending hitl_approvals row (the DB row
 * comes first) and does nothing else: no form is opened and nothing is sent. The jobs bot shows the request
 * in the founder's DM with the existing Auto-Apply button, and the Submit tap on the filled form stays the
 * only thing that sends (ADR-018). One role has at most one pending request: the thread id carries the row id.
 */

import { TENANT } from "../../core/config.js";
import { APPLY_REQUEST_PREFIX } from "../../db/apply-request-queries.js";
import { createInterrupt, getPendingInterrupt, resolveInterrupt } from "../../db/queries.js";
import type { JobApplication } from "../../db/schema.js";

const TTL_MS = 24 * 60 * 60 * 1000;

export const applyRequestThread = (rowId: string): string => `${APPLY_REQUEST_PREFIX}${rowId}`;

export interface ApplyRequestDeps {
  readonly now: () => Date;
  readonly pending: (thread: string) => Promise<{ interrupt_id: string; expires_at: Date } | null>;
  readonly create: (thread: string, payload: string, expiresAt: Date) => Promise<string>;
  readonly expire: (id: string) => Promise<void>;
}

export const defaultApplyRequestDeps: ApplyRequestDeps = {
  now: () => new Date(),
  pending: (thread) => getPendingInterrupt(thread),
  create: (thread, payload, expiresAt) =>
    createInterrupt({ thread_id: thread, tenant_id: TENANT, status: "pending", callback_data: payload, expires_at: expiresAt }),
  expire: async (id) => void (await resolveInterrupt(id, "expired")),
};

export type ApplyRequestResult =
  | { readonly ok: true; readonly created: boolean; readonly id: string }
  | { readonly ok: false; readonly reason: string };

/** Idempotent per role: a second call while a live request is pending returns it instead of adding one. */
export async function requestApply(row: JobApplication, deps: ApplyRequestDeps = defaultApplyRequestDeps): Promise<ApplyRequestResult> {
  if (row.applied_at) return { ok: false, reason: "already applied" };
  if (row.skipped_at) return { ok: false, reason: "the founder skipped this role" };
  if (!row.url) return { ok: false, reason: "the role has no application URL on file" };
  const thread = applyRequestThread(row.id);
  const now = deps.now();
  const existing = await deps.pending(thread);
  if (existing && existing.expires_at.getTime() > now.getTime()) return { ok: true, created: false, id: existing.interrupt_id };
  if (existing) await deps.expire(existing.interrupt_id);
  const payload = JSON.stringify({ action: "jobhunt_prepare_apply", rowId: row.id, profileId: row.profile_id, company: row.company, title: row.title });
  const id = await deps.create(thread, payload, new Date(now.getTime() + TTL_MS));
  return { ok: true, created: true, id };
}
