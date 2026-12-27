/**
 * Audit row for a founder's own "I applied" (T-43).
 * The bot sent nothing on these paths: the founder says he applied (the /applied command, the "I applied" button,
 * the hand-off page). The row is still audited, with `via: "self-reported"` and the surface, so it is never read as a
 * machine send. It shares the apply-submit key, so the bot cannot send the same role afterwards (ADR-018).
 */
import { TENANT } from "../core/config.js";
import type { JobApplication } from "../db/schema.js";
import { writeAuditEntry } from "../db/queries.js";
import { childLogger } from "../infra/logger.js";
import { auditKeyFor } from "./apply-submit.js";
import { markRowApplied } from "./jobhunt-buttons.js";

const log = childLogger({ module: "gateway:self-reported-audit" });

export type SelfReportSurface = "command" | "button" | "handoff";

/** Marks the row applied, then audits only when this call changed it (a repeat tap writes nothing). */
export async function markAppliedSelfReported(
  row: JobApplication,
  surface: SelfReportSurface,
  mark: typeof markRowApplied = markRowApplied,
): Promise<Awaited<ReturnType<typeof markRowApplied>>> {
  const result = await mark(row);
  if (!result.ok || result.already) return result;
  try {
    await writeAuditEntry({
      action: "job_application_submitted",
      idempotency_key: auditKeyFor(row.id),
      payload: { rowId: row.id, profileId: row.profile_id, company: row.company, title: row.title, via: "self-reported", surface },
      tenant_id: TENANT,
    });
  } catch (err) {
    // allow-failopen: the row is already marked applied; a lost audit row is logged, never a reason to report failure.
    log.error({ rowId: row.id, surface, err: (err as Error).message }, "self-reported audit row not written");
  }
  return result;
}
