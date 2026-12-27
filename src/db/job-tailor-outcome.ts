/**
 * job_applications: what a finished tailoring attempt writes (T-53). Sets tailor_status and, on success, the
 * S3 key of the CV; one audit row per success so the nightly scoreboard counts tailored rows per day (failures
 * are audited by recordTailorFailure, T-42).
 */

import { TENANT } from "../core/config.js";
import { childLogger } from "../infra/logger.js";
import { uploadFile } from "../infra/storage/s3-client.js";
import { writeAuditEntry } from "./queries.js";
import { recordTailoringResult } from "./job-queries.js";
import type { TailorOutcome } from "../tools/jobhunt/ats-tailor.js";

const log = childLogger({ module: "db:tailor-outcome" });

export const TAILOR_DONE_ACTION = "job_tailor_done";

export async function recordTailorOutcome(o: TailorOutcome): Promise<void> {
  if (o.status === "failed") {
    await recordTailoringResult(o.id, { tailorStatus: "failed", notes: (o.reason ?? "tailoring failed").slice(0, 200) });
    return;
  }
  let key: string | undefined;
  if (o.pdf) {
    try {
      const slug = o.company.toLowerCase().replace(/[^a-z0-9]+/g, "_");
      key = await uploadFile(o.pdf, "tailored_cv.pdf", o.id, `ready-applications/${new Date().toISOString().slice(0, 10)}/${slug}`);
    } catch (err) {
      // allow-failopen: the PDF is on disk and serves the send; a lost archive copy only leaves the S3 key empty.
      log.warn({ rowId: o.id, err: (err as Error).message }, "S3 archive of tailored CV failed");
    }
  }
  await recordTailoringResult(o.id, { tailorStatus: "tailored", ...(key ? { tailoredCvS3Key: key } : {}) });
  await writeAuditEntry({ action: TAILOR_DONE_ACTION, idempotency_key: `tailor-done:${o.id}`, payload: { rowId: o.id, profileId: o.profileId }, tenant_id: TENANT });
}
