/**
 * The ATS record of a CV made by /draft or the tailor_cv tool (T-161)
 * ===================================================================
 * The same record the sweep stores. Without it the sweep reads a CV made here as older work, builds it again and
 * replaces the file the founder already has and his cover letter was written from.
 */

import { childLogger } from "../../infra/logger.js";
import { buildAtsRecord } from "./ats-record.js";
import { checkReadiness } from "./cv-readiness.js";
import { overlapScore } from "./overlap.js";
import { countPdfPages, extractPdfText } from "./pdf-check.js";
import type { TailorCvResult } from "./tailor-cv.js";

const log = childLogger({ module: "jobhunt:packet-record" });

export async function recordPacketCv(input: {
  readonly rowId: string;
  readonly description: string;
  readonly markdown: string;
  readonly pdf: Buffer;
  readonly tailored: Pick<TailorCvResult, "matchedSkills" | "missingSkills" | "initialOverlapRatio" | "track">;
  readonly dictionaryName?: string;
}): Promise<void> {
  const { markdown, pdf, tailored, dictionaryName } = input;
  try {
    const pdfText = await extractPdfText(pdf);
    const pages = await countPdfPages(pdf);
    const readiness = checkReadiness({ pdfText, markdown, bytes: pdf.length, pages, matched: tailored.matchedSkills, dictionaryName });
    if (readiness.problems.length > 0) log.warn({ rowId: input.rowId, problems: readiness.problems }, "Drafted CV is not fully ATS-ready");
    const record = buildAtsRecord({
      ratio: tailored.initialOverlapRatio,
      matched: tailored.matchedSkills,
      missing: tailored.missingSkills,
      tailored: true,
      finalRatio: overlapScore(input.description, markdown, dictionaryName).ratio,
      track: tailored.track,
      readiness,
    });
    const { recordAts } = await import("../../db/job-apply-lane-queries.js");
    await recordAts(input.rowId, JSON.stringify(record));
  } catch (err) {
    // allow-failopen: the CV is on disk and about to be delivered; a lost record must not cost the founder the packet.
    log.warn({ rowId: input.rowId, err: (err as Error).message }, "ATS record of a drafted CV could not be stored");
  }
}
