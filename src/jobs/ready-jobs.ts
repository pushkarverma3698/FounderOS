/**
 * 5 ready jobs a day (T-145)
 * ==========================
 * 08:50 his time, in the jobs group: his 5 best open roles, each with the tailored CV, a cover letter and the link.
 * He submits them himself. Nothing here fills a form, submits anything or writes to anyone but him.
 *
 * One run a day: the day's marker is made before the first message and removed when nothing was delivered, so a
 * restart cannot post the same morning twice. A role is recorded as shown right after its files and card arrive, so
 * it never comes back. /ready runs the same job for the next 5, outside the daily marker.
 */

import fs from "node:fs";
import path from "node:path";
import type { Context } from "grammy";
import { z } from "zod";
import { dataRoot } from "../core/data-root.js";
import { appTimeZone } from "../core/time.js";
import type { JobApplication } from "../db/schema.js";
import { childLogger } from "../infra/logger.js";
import { jobsChatId, sendDocuments, sendMessageTo, sendToJobsChat, type JobsChatButton } from "../infra/telegram-send.js";
import { DEFAULT_PROFILE_ID, getProfile } from "../tools/jobhunt/profile-config.js";
import { fundedChatOf, type FundedChat } from "./funded-chat.js";
import { READY_EMPTY, READY_FAILED, readyCard, readyFiles, readyHeader, type ReadyFile, type ReadyLetter, type ReadyPack } from "./ready-jobs-format.js";
import { fillReadyJobs, rankReadyJobs, type ShownJobs } from "./ready-jobs-pick.js";

const log = childLogger({ module: "ready-jobs" });

/** 08:50 in appTimeZone(), before the 09:10 startups digest. */
export const READY_CRON = "50 8 * * *";
const KEEP_SHOWN_MS = 90 * 86_400_000;
const shownSchema = z.record(z.object({ at: z.string().datetime(), company: z.string(), via: z.literal("fresh").optional() }));

export interface ReadyDeps {
  readonly candidate: string;
  readonly now: () => Date;
  readonly rows: () => Promise<JobApplication[]>;
  /** The CV made for this row, or null. Never the base CV: the card promises a tailored one. */
  readonly cv: (row: JobApplication) => Promise<Buffer | null>;
  readonly letter: (row: JobApplication) => Promise<ReadyLetter>;
  readonly answerUrl: (row: JobApplication, now: Date) => string | null;
  readonly send: (html: string, keyboard?: JobsChatButton[][]) => Promise<void>;
  readonly sendFiles: (files: readonly ReadyFile[]) => Promise<void>;
  readonly readShown: () => ShownJobs;
  readonly writeShown: (shown: ShownJobs) => void;
  /** Take today's run; false when it was already taken. */
  readonly claimDay: (now: Date) => boolean;
  readonly releaseDay: (now: Date) => void;
}

export interface ReadyOutcome {
  readonly status: "sent" | "empty" | "already" | "failed";
  readonly delivered: number;
}

export const reasonOf = (err: unknown): string => (err instanceof Error ? err.message : String(err)).slice(0, 300);

/** The CV, letter and answer page for one role; null when its CV cannot be read. */
export async function preparePack(row: JobApplication, now: Date, d: Pick<ReadyDeps, "cv" | "letter" | "answerUrl">): Promise<ReadyPack | null> {
  const cv = await d.cv(row);
  if (!cv) return null;
  const letter = await d.letter(row).catch((err: unknown): ReadyLetter => ({ ok: false, reason: reasonOf(err) }));
  return { row, cv, letter, answerUrl: d.answerUrl(row, now) };
}

async function deliver(packs: readonly ReadyPack[], start: ShownJobs, d: ReadyDeps): Promise<number> {
  await d.send(readyHeader(packs.length));
  let shown = start;
  let delivered = 0;
  for (const [i, pack] of packs.entries()) {
    const { row } = pack;
    try {
      const filesSent = await d.sendFiles(readyFiles(d.candidate, pack)).then(
        () => true,
        (err: unknown) => {
          log.error({ row: row.id, err: reasonOf(err) }, "Ready job files not sent"); // allow-failopen: the card says the files did not arrive
          return false;
        },
      );
      const card = readyCard(i + 1, packs.length, pack, filesSent);
      await d.send(card.text, card.keyboard);
      delivered += 1;
      if (filesSent) {
        shown = { ...shown, [row.id]: { at: d.now().toISOString(), company: row.company } };
        d.writeShown(shown);
      }
      log.info({ row: row.id, company: row.company, filesSent, letter: pack.letter.ok }, "Ready job sent");
    } catch (err) {
      // allow-failopen: one job's failure is logged and must not cost him the others; none delivered is reported below.
      log.error({ row: row.id, err: reasonOf(err) }, "Ready job failed");
    }
  }
  return delivered;
}

/** `daily` is the 08:50 run, at most once a day. /ready is not limited. Never throws. */
export async function runReadyJobs(d: ReadyDeps, daily: boolean): Promise<ReadyOutcome> {
  const now = d.now();
  let claimed = false;
  try {
    if (daily && !(claimed = d.claimDay(now))) return { status: "already", delivered: 0 };
    const shown = d.readShown();
    const ranked = rankReadyJobs(await d.rows(), shown, now);
    const packs = await fillReadyJobs(ranked, (row) => preparePack(row, now, d));
    log.info({ eligible: ranked.length, prepared: packs.length }, "Ready jobs prepared");
    if (packs.length === 0) {
      if (ranked.length > 0) throw new Error(`no tailored CV could be read for ${ranked.length} ready rows`);
      await d.send(READY_EMPTY);
      return { status: "empty", delivered: 0 };
    }
    const delivered = await deliver(packs, shown, d);
    if (delivered === 0) throw new Error("no card was delivered");
    return { status: "sent", delivered };
  } catch (err) {
    log.error({ err: reasonOf(err) }, "Ready jobs run failed");
    try {
      if (claimed) d.releaseDay(now);
      await d.send(READY_FAILED);
    } catch (sendErr) {
      log.error({ err: reasonOf(sendErr) }, "Ready jobs failure line also failed"); // allow-failopen: the log is the last resort
    }
    return { status: "failed", delivered: 0 };
  }
}

const stateDir = (): string => path.join(dataRoot(), "ready-jobs");
const shownPath = (): string => path.join(stateDir(), "shown.json");
const dayPath = (now: Date): string => path.join(stateDir(), `${now.toLocaleDateString("en-CA", { timeZone: appTimeZone() })}.sent`);

/** The two files this job keeps, under the deploy-surviving data root. */
export const readyState: Pick<ReadyDeps, "readShown" | "writeShown" | "claimDay" | "releaseDay"> = {
  readShown: () => (fs.existsSync(shownPath()) ? shownSchema.parse(JSON.parse(fs.readFileSync(shownPath(), "utf8"))) : {}),
  writeShown: (shown) => {
    fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    const oldest = Date.now() - KEEP_SHOWN_MS;
    const kept = Object.fromEntries(Object.entries(shown).filter(([, s]) => Date.parse(s.at) >= oldest));
    const tmp = `${shownPath()}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(kept), { mode: 0o600 });
    fs.renameSync(tmp, shownPath());
  },
  claimDay: (now) => {
    fs.mkdirSync(stateDir(), { recursive: true, mode: 0o700 });
    try {
      fs.closeSync(fs.openSync(dayPath(now), "wx", 0o600));
      return true;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "EEXIST") return false;
      throw err;
    }
  },
  releaseDay: (now) => fs.rmSync(dayPath(now), { force: true }),
};

const asPdf = (data: Buffer): Buffer | null => (data.subarray(0, 5).toString("latin1") === "%PDF-" ? data : null);

/** Heavy modules load on the first run, not with the scheduler. */
export async function realReadyDeps(chat: FundedChat): Promise<ReadyDeps> {
  const profile = getProfile(DEFAULT_PROFILE_ID);
  const { listApplyQueue } = await import("../db/apply-queries.js");
  const { downloadFile } = await import("../infra/storage/s3-client.js");
  const { artifactDirForChat, resolveCoverLetter } = await import("../gateway/apply-material.js");
  const { buildApplyUrl, loadApplySnapshot, readApplyLinkConfig } = await import("../tools/jobhunt/apply-link.js");
  const { env } = await import("../core/config.js");
  const chatId = chat === "jobs" ? jobsChatId() : env.TELEGRAM_CHAT_ID;
  return {
    candidate: profile.candidateName,
    now: () => new Date(),
    rows: () => listApplyQueue(undefined, profile.id, ["do_today"]),
    cv: async (row) => {
      try {
        const pdf = row.tailored_cv_s3_key ? asPdf(await downloadFile(row.tailored_cv_s3_key)) : null;
        if (!pdf) log.warn({ row: row.id }, "Tailored CV on file is not a PDF; taking the next role");
        return pdf;
      } catch (err) {
        log.warn({ row: row.id, err: reasonOf(err) }, "Tailored CV not readable; taking the next role"); // allow-failopen: the next role takes its place, and none at all fails the run
        return null;
      }
    },
    letter: async (row) => {
      const made = await resolveCoverLetter(row, profile, artifactDirForChat(chatId));
      return made.ok ? { ok: true, text: made.letter.text, pdf: await fs.promises.readFile(made.letter.pdfPath) } : made;
    },
    answerUrl: (row, now) => {
      const cfg = readApplyLinkConfig();
      const snap = loadApplySnapshot(row.id);
      return cfg.ok && snap && snap.profileId === row.profile_id ? buildApplyUrl(cfg, row.id, row.profile_id, now.getTime()) : null;
    },
    send: async (html, keyboard = []) => {
      if (chat === "jobs") return sendToJobsChat(html, "HTML", keyboard, { linkPreview: false });
      const markup = keyboard.length > 0 ? { reply_markup: { inline_keyboard: keyboard } } : {};
      await sendMessageTo(chatId, html, { parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...markup });
    },
    sendFiles: (files) => sendDocuments(files, chatId),
    ...readyState,
  };
}

type Job = (chat: FundedChat, daily: boolean) => Promise<unknown>;
const realJob: Job = async (chat, daily) => runReadyJobs(await realReadyDeps(chat), daily);
let running: { readonly isPush: boolean; readonly done: Promise<unknown> } | null = null;

/**
 * One run at a time, shared by the cron, /ready and the after-sweep push: two at once would pick the same jobs. Null when
 * a run he waits for is already going. The push gives way: it is skipped while one runs, and one he asks for during a
 * push starts right after it.
 */
export function runExclusive(job: () => Promise<unknown>, isPush = false): Promise<unknown> | null {
  if (running && (isPush || !running.isPush)) return null;
  const work = running ? running.done.then(job, job) : job();
  const mine = { isPush, done: work.finally(() => { if (running === mine) running = null; }) };
  running = mine;
  return mine.done;
}
const start = (chat: FundedChat, daily: boolean, job: Job): Promise<unknown> | null => runExclusive(() => job(chat, daily));

export async function runReadyJobsCron(job: Job = realJob): Promise<void> {
  const run = start("jobs", true, job);
  if (!run) log.info("Ready jobs already running from /ready; the cron run is skipped");
  await run;
}

/** /ready: the next 5 now. Answers at once; the jobs arrive as their own messages. */
export async function handleReady(ctx: Context, ownerUserId: string | null, job: Job = realJob): Promise<void> {
  const chat = fundedChatOf(ctx, ownerUserId);
  if (chat === null) {
    await ctx.reply("Only the founder can use this, in the jobs group or his own chat.");
    return;
  }
  // Detached: the bot handles updates one at a time, and five letters take minutes.
  const run = start(chat, false, job);
  run?.catch((err: unknown) => log.error({ err: reasonOf(err) }, "Ready jobs from /ready failed"));
  await ctx.reply(run ? "Preparing your next 5 jobs. They arrive in a few minutes." : "The ready jobs are already being prepared. They arrive as their own messages.");
}
