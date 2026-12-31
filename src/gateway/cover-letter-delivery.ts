/**
 * FounderOS — delivering the cover letter
 * ========================================
 * Split out of jobhunt-commands.ts, which the LOC budget caught at 473 lines.
 * The split is the right shape anyway: composing the two application artefacts
 * and delivering one of them are different jobs, and this file is the second.
 */

import type { Context } from "grammy";
import { recordTailoringResult } from "../db/job-queries.js";
import { buildCoverLetter, type CoverLetterModel, type CoverLetterOptions } from "../tools/jobhunt/cover-letter.js";
import { vetLetter } from "../tools/jobhunt/cover-letter-facts.js";
import { invokeWorkerWithFallbacks } from "../agents/worker-invoke.js";
import { downloadFile, uploadFile } from "../infra/storage/s3-client.js";
import { applyProfilePathFor, readApplyProfile } from "../tools/jobhunt/apply-profile.js";
import { readCandidateDossier } from "../tools/jobhunt/candidate-dossier.js";
import { DEFAULT_PROFILE_ID, listProfiles } from "../tools/jobhunt/profile-config.js";
import { safeHtml } from "./safe-html.js";
import { childLogger } from "../infra/logger.js";
import type { JobApplication } from "../db/schema.js";

const log = childLogger({ module: "gateway:cover-letter" });

/**
 * True, reusable facts the CV doesn't always carry. Founder's own words,
 * condensed from his 2026-08-24 cover letter draft — not generated.
 *
 * Unrelated to the `founder_context` DB table/`getFounderContext` in
 * db/schema.ts + db/queries.ts (that one is a mutable, agent-writable
 * business-state cache; this is a static, code-authored identity fact).
 *
 * No date here may expire: the closing month of the guesthouse was removed on
 * 2026-12-31, a month after it stopped being true (T-162).
 */
const FOUNDER_CONTEXT =
  "I have been working for myself since February 2026 — I co-founded a small " +
  "engineering studio that has not yet taken on clients, and I ran a " +
  "guesthouse in Himachal Pradesh. Both were real work. I am looking to " +
  "come back into a team and can start immediately. I am relocating to the Netherlands and hold a Dutch partner " +
  "permit with full work rights.";

/**
 * The founder's biography goes only into the founder's own letters. A letter
 * drafted for another profile (the wife's, say) goes to a real company, and
 * must not carry his guesthouse, studio or relocation story.
 */
export function founderContextFor(profileId: string): string | undefined {
  return profileId === DEFAULT_PROFILE_ID ? FOUNDER_CONTEXT : undefined;
}

/**
 * Write the cover letter and put it in the chat, ready to paste.
 *
 * SENT AS TEXT, NOT A FILE, because of how an application is actually
 * submitted: the CV is uploaded and the letter is pasted into a box. A PDF he
 * has to open and copy out of is a worse version of a message he can already
 * read, and Telegram's own copy control works on a text message.
 *
 * SENT BEFORE the CV delivery turn, so the letter is on screen while the kernel
 * takes its time over `deliver_artifact` and its approval card.
 *
 * NEVER FATAL. The tailored CV is already on disk and about to be delivered. A
 * provider outage, or a draft that could not be cleaned up to the voice rules,
 * costs the letter and not the application — but it says so out loud, because a
 * `/draft` that quietly produced half of what it used to is exactly the kind of
 * silent regression this lane has been bitten by before.
 */
export async function sendCoverLetter(
  ctx: Context,
  row: JobApplication,
  cvMarkdown: string,
): Promise<void> {
  const written = await writeCoverLetter(row, cvMarkdown);
  if (!written.ok) {
    await ctx.reply(
      `⚠ No cover letter this time: ${safeHtml(written.reason.slice(0, 900))}\n` +
        `The tailored CV is still on its way.`,
      { parse_mode: "HTML" },
    );
    return;
  }
  await ctx.reply(
    `<b>Cover letter — ${safeHtml(row.company)}</b>\n` +
      `<i>Tap to copy, then paste it into the application form.</i>\n\n` +
      `<pre>${safeHtml(written.letter)}</pre>`,
    { parse_mode: "HTML" },
  );
}

/**
 * Write the letter and archive it (`cover_letter_s3_key`). Shared by `/draft`, which pastes it into the
 * chat, and `/apply`, which attaches it to the form. A failure is a reason, never a throw.
 */
export async function writeCoverLetter(
  row: JobApplication,
  cvMarkdown: string,
): Promise<{ readonly ok: true; readonly letter: string } | { readonly ok: false; readonly reason: string }> {
  // cover-letter.ts is deliberately ignorant of LangChain so its tests cost
  // nothing and run offline. The role/content pairs it speaks map onto
  // LangChain's tuple message form here, at the one place that knows both.
  //
  // Through the fallback chain, not the bare primary: this used to call
  // `getWorkerModel().invoke` directly, so a Gemini 503 cost the letter even
  // though two working fallbacks were configured on the same key (prod,
  // 2026-08-21). The CV half had the identical bug.
  const model: CoverLetterModel = {
    invoke: (messages) =>
      invokeWorkerWithFallbacks(messages, { attribution: { agent: "jobhunt", stage: "worker" } }),
  };

  const options = await letterOptions(row, cvMarkdown);
  const result = await buildCoverLetter(
    options,
    model,
  );

  if (!result.success && result.kind === "empty") {
    const earlier = await existingDraftLetter(row, options);
    if (earlier) return { ok: true, letter: earlier };
  }

  if (!result.success || !result.letter) {
    log.warn(
      { id: row.id, company: row.company, reason: result.error },
      "Cover letter not produced",
    );
    return { ok: false, reason: result.error ?? "unknown" };
  }

  await archiveCoverLetter(row, result.letter);
  return { ok: true, letter: result.letter };
}

/** What the letter writer and the fact check know about this row and candidate. */
async function letterOptions(row: JobApplication, cvMarkdown: string): Promise<CoverLetterOptions> {
  const [profile, dossier] = await Promise.all([
    readApplyProfile(applyProfilePathFor(row.profile_id)),
    readCandidateDossier(row.profile_id),
  ]);
  const answers = profile.ok ? profile.profile.answers : undefined;
  const noticeDetail = dossier?.facts["notice period"] ?? answers?.notice_period_detail;
  return {
    companyName: row.company,
    jobTitle: row.title,
    jobDescription: row.description ?? "",
    track: row.track,
    cvText: cvMarkdown,
    founderContext: founderContextFor(row.profile_id),
    postingCountry: row.country ?? undefined,
    dictionaryName: listProfiles().find((p) => p.id === row.profile_id)?.skillsDictionaryName,
    dossierText: dossier?.rawText,
    notice: {
      ...(answers?.notice_period_days !== undefined ? { days: answers.notice_period_days } : {}),
      ...(noticeDetail ? { detail: noticeDetail } : {}),
    },
  };
}

function vetAgainst(text: string, o: CoverLetterOptions): string | null {
  return vetLetter(text, {
    postingCountry: o.postingCountry,
    sourceText: [o.cvText, o.founderContext ?? "", o.dossierText ?? ""].join("\n"),
    exemptText: `${o.companyName} ${o.jobTitle}`,
    notice: o.notice,
    postingText: o.jobDescription,
    companyName: o.companyName,
    dictionaryName: o.dictionaryName,
  });
}

/**
 * An archived letter passed through the same fact check as a new one. Letters archived before the check
 * existed carry the claims it blocks, and `/apply` attaches them unread. Null means: do not use it.
 */
export async function vetArchivedLetter(row: JobApplication, text: string, cvMarkdown: string): Promise<string | null> {
  return vetAgainst(text, await letterOptions(row, cvMarkdown));
}

/** The letter `/draft` archived for this row, when there is one and it passes the fact check. */
async function existingDraftLetter(row: JobApplication, options: CoverLetterOptions): Promise<string | null> {
  if (!row.cover_letter_s3_key) return null;
  try {
    const raw = (await downloadFile(row.cover_letter_s3_key)).toString("utf8").trim();
    const text = raw.length > 0 ? vetAgainst(raw, options) : null;
    if (text) log.warn({ id: row.id }, "Model returned no letter twice — using the archived /draft letter");
    return text;
  } catch (err) {
    // allow-failopen: no archived copy only means there is no fallback; the typed "no letter" result still reaches the founder.
    log.warn({ id: row.id, err: (err as Error).message }, "Archived /draft letter could not be read");
    return null;
  }
}

/**
 * Keep a copy beside the CV in S3. Best-effort, exactly like `archiveTailoredCv`.
 *
 * `cover_letter_s3_key` has existed on `job_applications` since the table was
 * written and nothing has ever set it. Writing it here is what makes the column
 * mean something: two weeks from now, "what did I actually send Ockto" has an
 * answer that is not a guess.
 */
async function archiveCoverLetter(row: JobApplication, letter: string): Promise<void> {
  try {
    const prefix = `ready-applications/${new Date().toISOString().slice(0, 10)}/${row.company.toLowerCase().replace(/[^a-z0-9]+/g, "_")}`;
    const key = await uploadFile(Buffer.from(letter, "utf8"), "cover_letter.txt", row.id, prefix);
    await recordTailoringResult(row.id, { tailorStatus: "tailored", coverLetterS3Key: key });
  } catch (err) {
    // allow-failopen: the letter is already written and about to reach Telegram;
    // losing the archive copy must not cost the founder the delivery itself.
    log.warn(
      { id: row.id, company: row.company, err: (err as Error).message },
      "S3 archive of the cover letter failed — Telegram delivery still proceeds",
    );
  }
}
