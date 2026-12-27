/**
 * Acting on a founderos-app answer (T-37)
 * =======================================
 * Called only after the signature and the delivery id are checked. The row is re-checked first: it must still have
 * its hand-off snapshot and must not be applied or skipped. Otherwise the answer is stale (the route answers 410).
 *   "Copy answers" -> sends the hand-off card (the Copy answers button) to the chat that owns the row.
 *   "Skip"         -> markRowSkipped (the same write as the digest's skip button).
 * Nothing here submits to an employer.
 */

import { InlineKeyboard } from "grammy";
import { getApplicationById } from "../db/apply-queries.js";
import type { JobApplication } from "../db/schema.js";
import { buildApplyUrl, loadApplySnapshot, readApplyLinkConfig, type ApplySnapshot } from "../tools/jobhunt/apply-link.js";
import { getProfile } from "../tools/jobhunt/profile-config.js";
import { opensInTelegram, withHandoffButton } from "./apply-handoff-card.js";
import { OPT_COPY, OPT_SKIP } from "./apply-handoff-queue.js";
import { botSender, type ApplySender } from "./apply-session.js";
import { markRowSkipped } from "./jobhunt-buttons.js";
import { safeHtml } from "./safe-html.js";

export type ActOutcome = "done" | "stale" | "failed";

export interface ActDeps {
  readonly loadSnapshot: (rowId: string) => ApplySnapshot | null;
  readonly loadRow: (rowId: string, profileId: string) => Promise<JobApplication | null>;
  readonly skip: typeof markRowSkipped;
  readonly senderFor: (chatId: string) => ApplySender;
  readonly linkFor: (rowId: string, profileId: string) => string | null;
}

export const defaultActDeps: ActDeps = {
  loadSnapshot: loadApplySnapshot,
  loadRow: (rowId, profileId) => getApplicationById(rowId, getProfile(profileId).tenantId),
  skip: markRowSkipped,
  senderFor: botSender,
  linkFor: (rowId, profileId) => {
    const cfg = readApplyLinkConfig();
    return cfg.ok ? buildApplyUrl(cfg, rowId, profileId) : null;
  },
};

export async function actOnAnswer(rowId: string, answer: string, deps: ActDeps = defaultActDeps): Promise<ActOutcome> {
  if (answer !== OPT_COPY && answer !== OPT_SKIP) return "stale";
  const snap = deps.loadSnapshot(rowId);
  if (!snap) return "stale";
  let row: JobApplication | null;
  try {
    row = await deps.loadRow(rowId, snap.profileId);
  } catch {
    // allow-failopen: an unreadable row answers 500 so the app retries; nothing was acted on.
    return "failed";
  }
  if (!row || row.stage === "applied" || row.applied_at || row.skipped_at) return "stale";
  if (answer === OPT_SKIP) return (await deps.skip(row)).ok ? "done" : "failed";
  const url = deps.linkFor(rowId, snap.profileId);
  if (!url) return "failed";
  const kb = withHandoffButton(new InlineKeyboard(), { url, inTelegram: opensInTelegram(snap.chatId, url) });
  if (/^https?:\/\//i.test(snap.targetUrl)) kb.row().url("🔗 Company page (not prefilled)", snap.targetUrl);
  await deps.senderFor(snap.chatId).text(
    `📋 Apply by hand: <b>${safeHtml(snap.company)}</b> — ${safeHtml(snap.title)}\nTap <b>Copy answers</b> for every answer, one tap each.`,
    kb,
  );
  return "done";
}
