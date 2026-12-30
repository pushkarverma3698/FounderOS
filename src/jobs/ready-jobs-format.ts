/**
 * The daily 5 ready jobs, as text, buttons and file names (T-145, pure)
 * =====================================================================
 * One card per job under its CV and letter: what the role is, why it fits, what the CV lacks, how the form behaves,
 * and the letter to copy. The buttons are the evening batch's: open, prepare, Applied, Skip.
 */

import type { JobApplication } from "../db/schema.js";
import type { JobsChatButton } from "../infra/telegram-send.js";
import { parseAts } from "../tools/jobhunt/ats-record.js";
import { esc, link, sanitizeTelegramUrl, truncateAtWord } from "../tools/jobhunt/telegram-format.js";
import { JOB_CALLBACK_PREFIX, jobCallbackData } from "../tools/jobhunt/job-ref.js";
import { roleButtons } from "./apply-evening-format.js";
import { readyMarket } from "./ready-jobs-pick.js";

/** With the rest of the card this stays under Telegram's 4,096 characters. */
const MAX_LETTER_CHARS = 2800;
const MAX_REASON_CHARS = 240;
const PLACE = { netherlands: "Netherlands", india: "India", unplaced: "Location not confirmed" } as const;
const SPONSOR: Readonly<Record<string, string>> = { sponsor: "licensed sponsor", "not-sponsor": "not on the sponsor register" };

export type ReadyLetter = { readonly ok: true; readonly text: string; readonly pdf: Buffer } | { readonly ok: false; readonly reason: string };

export interface ReadyPack {
  readonly row: JobApplication;
  readonly cv: Buffer;
  readonly letter: ReadyLetter;
  readonly answerUrl: string | null;
}

export interface ReadyFile {
  readonly name: string;
  readonly data: Buffer;
}

const fileSlug = (text: string): string => text.normalize("NFKD").replace(/[^A-Za-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 60);

/** Named for the recruiter who opens them, not for our storage. */
export function readyFiles(candidate: string, pack: ReadyPack): ReadyFile[] {
  const name = (kind: string): string => `${[candidate, kind, pack.row.company].map(fileSlug).filter(Boolean).join("-")}.pdf`;
  return [{ name: name("CV"), data: pack.cv }, ...(pack.letter.ok ? [{ name: name("Cover-Letter"), data: pack.letter.pdf }] : [])];
}

export function readyHeader(count: number): string {
  return `<b>${count} job${count === 1 ? "" : "s"} ready to submit</b>\nEach has its CV and cover letter above it. Open the job, submit it, then tap Applied: that also stops auto-apply from sending it a second time.`;
}

export const READY_EMPTY = "No new job is ready to submit right now. Nothing open is both confirmed live and a good match with a CV made for it.";
export const READY_FAILED = "The ready jobs could not be sent. Send /ready to try again.";

function howToApply({ row, answerUrl }: ReadyPack): string {
  if (row.apply_lane === "auto") return `The form can be filled for you: tap ${answerUrl ? "Answer" : "Prepare"}.`;
  const reason = (row.apply_lane_reason ?? "").trim();
  return reason ? `The form: ${esc(truncateAtWord(reason, MAX_REASON_CHARS))}` : "";
}

/** What the role is, why it fits, how its form behaves and the letter: the body both cards share. */
function cardBody(pack: ReadyPack, posted: string, filesNote: string): string[] {
  const { row, letter } = pack;
  const market = readyMarket(row);
  const ats = parseAts(row.ats_json);
  const overlap = ats?.finalOverlapRatio ?? ats?.initialOverlapRatio;
  const facts = [PLACE[market], market === "netherlands" ? (SPONSOR[row.sponsor_verdict] ?? "sponsor licence not confirmed") : "", posted].filter(Boolean);
  return [
    link(row.title, row.url),
    facts.join(" · "),
    "",
    ats?.matchedSkills.length ? `Why it fits: ${esc(ats.matchedSkills.join(", "))}${overlap === undefined ? "" : ` (CV match ${Math.round(overlap * 100)}%)`}` : "",
    ats?.missingSkills.length ? `Not in your CV: ${esc(ats.missingSkills.join(", "))}` : "",
    howToApply(pack),
    filesNote,
    letter.ok ? `\nCover letter:\n<blockquote expandable>${esc(truncateAtWord(letter.text, MAX_LETTER_CHARS))}</blockquote>` : `⚠ No cover letter: ${esc(truncateAtWord(letter.reason, MAX_REASON_CHARS))}`,
  ].filter((line, i) => line !== "" || i === 2);
}

/** `filesSent` false: the CV and letter did not arrive, and the card has to say so. */
export function readyCard(n: number, total: number, pack: ReadyPack, filesSent: boolean): { text: string; keyboard: JobsChatButton[][] } {
  const { row } = pack;
  const posted = row.posted_at ? `posted ${row.posted_at.toISOString().slice(0, 10)}` : "";
  const filesNote = filesSent ? "" : "⚠ The CV and letter files could not be sent. Send /ready to get this job again.";
  const text = [`<b>${n} of ${total}: ${esc(row.company)}</b>`, ...cardBody(pack, posted, filesNote)].join("\n");
  const keyboard = roleButtons(n, {
    id: row.id, company: row.company, title: row.title, url: row.url ?? null, answerUrl: pack.answerUrl,
    lane: row.apply_lane === "hand_off" ? "hand_off" : "needs_you", reason: row.apply_lane_reason ?? "",
  });
  return { text, keyboard };
}

const age = (from: Date, now: Date): string => {
  const min = Math.max(0, Math.round((now.getTime() - from.getTime()) / 60_000));
  return min < 90 ? `${min} min ago` : `${Math.round(min / 60)} h ago`;
};

/** One main button on its own row: the page that sends it, or the form itself when only a person can pass its bot check. */
function freshButtons({ row, answerUrl }: ReadyPack): JobsChatButton[][] {
  const prepare = `${JOB_CALLBACK_PREFIX}f:${row.id}`;
  const posting = sanitizeTelegramUrl(row.url);
  const open: JobsChatButton[] = posting ? [{ text: "🔗 Open the form", url: posting }] : [];
  const copy: JobsChatButton = answerUrl ? { text: "📋 Copy answers", url: `${answerUrl.replace(/\/+$/, "")}/handoff` } : { text: "📋 Copy answers", callback_data: prepare };
  const page: JobsChatButton = answerUrl ? { text: row.apply_lane === "auto" ? "🚀 Review and send" : "✍ Answer and send", url: answerUrl } : { text: "🚀 Prepare", callback_data: prepare };
  const [main, second] = row.apply_lane === "hand_off" ? [open, [copy]] : [[page], open];
  return [main, second, [
    { text: "✅ Applied", callback_data: jobCallbackData("applied", row.id) },
    { text: "⏭ Skip", callback_data: jobCallbackData("skipped", row.id) },
  ]].filter((buttons) => buttons.length > 0);
}

/** A job sent right after the sweep that caught it (T-155). */
export function freshCard(pack: ReadyPack, now: Date, filesSent: boolean): { text: string; keyboard: JobsChatButton[][] } {
  const { row } = pack;
  const posted = [row.posted_at ? `posted ${age(row.posted_at, now)}` : "", row.created_at ? `caught ${age(row.created_at, now)}` : ""].filter(Boolean).join(", ");
  const filesNote = filesSent ? "" : "⚠ The CV and letter files could not be sent.";
  const text = [`<b>New: ${esc(row.company)}</b>`, ...cardBody(pack, posted, filesNote), "Sent it yourself? Tap Applied, so it is not sent twice."].join("\n");
  return { text, keyboard: freshButtons(pack) };
}
