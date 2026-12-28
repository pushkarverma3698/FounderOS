/**
 * FounderOS: /funded, the funded-startups digest on demand (T-138)
 * ================================================================
 * The 09:10 cron was the only way to run the digest, so a failed morning cost a
 * day (2026-12-28). /funded runs the same job for the founder, from
 * his own DM or the jobs group, and the digest arrives in the chat he asked from (T-139).
 *
 * One run at a time, shared by the cron and the command: two runs at once would
 * both read the same unsent rows and send him the digest twice.
 */

import type { Context } from "grammy";
import { childLogger } from "../infra/logger.js";
import { fundedChatOf } from "./funded-chat.js";
import { realFundedDigestDeps, runFundedDigestJob } from "./funded-digest.js";

const log = childLogger({ module: "funded-command" });

type Job = () => Promise<unknown>;
let running: Promise<unknown> | null = null;

/** Start the digest job unless one is already running. Null when it is. The cron and /funded both come through here. */
export function startFundedDigest(job: Job = runFundedDigestJob): Promise<unknown> | null {
  if (running) return null;
  running = job().finally(() => {
    running = null;
  });
  return running;
}

/** The cron entry: one run, or a log line when /funded is already doing it. */
export async function runFundedDigestCron(job?: Job): Promise<void> {
  const run = startFundedDigest(job);
  if (!run) log.info("Digest already running from /funded; the cron run is skipped");
  await run;
}

/** /funded. Answers at once; the digest, or its one failure line, arrives as its own message. */
export async function handleFunded(ctx: Context, ownerUserId: string | null, job?: Job): Promise<void> {
  const chat = fundedChatOf(ctx, ownerUserId);
  if (chat === null) {
    await ctx.reply("Only the founder can use this, in the jobs group or his own chat.");
    return;
  }
  // Detached: the bot handles updates one at a time, so waiting here would freeze every other command.
  const run = startFundedDigest(job ?? (() => runFundedDigestJob(realFundedDigestDeps(chat))));
  run?.catch((err: unknown) => log.error({ err: String(err).slice(0, 200) }, "Funded digest from /funded failed"));
  await ctx.reply(run ? "Reading the funding news now. The digest arrives in a few minutes." : "The digest is already running. It arrives as its own message.");
}
