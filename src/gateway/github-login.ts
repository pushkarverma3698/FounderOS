/**
 * FounderOS — /github: does GitHub accept work from the server, and sign claude-agent in again
 * ============================================================================================
 * Spec: docs/plans/2026-12-16-telegram-github-login.md ("What he sees", "Bot rules"). The server side
 * is the GitHub sign-in helper behind github-login-client.ts; the `founderos` account (the one this
 * bot runs as) is checked in-process by src/infra/github-probe.ts.
 *
 * Only his private chat with the bot. One open attempt at a time; a new one closes the old. Nothing
 * is pasted back (GitHub's device flow), so no text handler is involved. Every message of the flow is
 * sent inside screenQuiet, and the loggers here receive the account, the event and the reason only:
 * never the one-time code.
 */

import type { Context } from "grammy";
import { childLogger } from "../infra/logger.js";
import { screenQuiet } from "../infra/screen-log.js";
import { probeGithubAccount, type GithubAccount, type PushState } from "../infra/github-probe.js";
import { esc } from "../tools/jobhunt/telegram-format.js";
import { isFounderDm } from "./decision-loop.js";
import {
  GITHUB_DEVICE_URL,
  fetchGithubStatus,
  startGithubLogin,
  type GithubClientOptions,
  type GithubFailReason,
  type GithubFinal,
  type GithubLoginAttempt,
} from "./github-login-client.js";

const log = childLogger({ module: "gateway:github-login" });

export const GITHUB_PREFIX = "gh:";
export const SIGN_IN_DATA = `${GITHUB_PREFIX}login`;
/** Runs the routines; the helper signs this one in. */
export const ROUTINE_ACCOUNT = "claude-agent";
/** Runs this bot; checked in-process, never signed in from here. */
export const BOT_ACCOUNT = "founderos";
/** The GitHub user both accounts must be. */
export const EXPECTED_GITHUB_LOGIN = "pushkarverma3698";

// ── Wording ──────────────────────────────────────────────────────────────────────────────────

export const REFUSED_TEXT = "GitHub sign-in only works in my private chat with you.";
export const NOT_ANSWERING_TEXT = "The server's GitHub sign-in helper is not answering. Send /github again in a minute.";
const EMAIL_FIX = "GitHub refuses pushes: the account email is not verified. Open github.com/settings/emails, tap Resend, then the link in Gmail.";

/** What GitHub thinks of one server account, in one line. */
export function accountLine(a: GithubAccount): string {
  const who = `${esc(a.account)}: `;
  if (a.push === "email_unverified") return who + EMAIL_FIX;
  if (a.push === "error" && !a.login) return `${who}the check got no answer from GitHub. Send /github again in a minute.`;
  if (!a.tokenOk || !a.login || a.push === "no_token") return `${who}not signed in`;
  const login = esc(a.login);
  switch (a.push) {
    case "ok":
      return `${who}${login}, pushes OK`;
    case "denied":
      return `${who}${login}, but GitHub refuses pushes from this account to ${EXPECTED_GITHUB_LOGIN}'s repos. Check the account's access on github.com.`;
    case "error":
      return `${who}${login}, but the push check got no answer from GitHub. Send /github again in a minute.`;
  }
}

export function failureText(reason: GithubFailReason): string {
  switch (reason) {
    case "busy":
      return "Another GitHub sign-in is already running. Wait a minute, then send /github again.";
    case "unavailable":
      return "GitHub did not give a sign-in code. Send /github again in a minute.";
    case "expired":
      return "The 15 minutes ran out before GitHub saw the code. Send /github to start again.";
    case "denied":
      return "You refused the sign-in on GitHub. Nothing was changed. Send /github to start again.";
    case "wrong_account":
      return `You signed in as a different GitHub user, not ${EXPECTED_GITHUB_LOGIN}. Nothing was changed. Switch accounts on github.com, then send /github again.`;
    case "not_saved":
      return "GitHub accepted the sign-in but the server could not save it. The old sign-in is still in place. Send /github to try again.";
    case "bad_request":
      return "The server did not understand the request. Send /github to try again.";
    case "not_answering":
      return NOT_ANSWERING_TEXT;
  }
}

export function doneText(login: string, push: PushState): string {
  const head = `Signed in as ${esc(login)}.`;
  switch (push) {
    case "ok":
      return `${head} Pushes OK.`;
    case "email_unverified":
      return `${head} ${EMAIL_FIX}`;
    case "denied":
      return `${head} GitHub still refuses pushes from this account. Check its access on github.com.`;
    case "no_token":
    case "error":
      return `${head} The push check got no answer from GitHub. Send /github in a minute to check again.`;
  }
}

export function codeText(userCode: string, expiresInSec: number): string {
  return [
    `Sign in <b>${ROUTINE_ACCOUNT}</b> on GitHub as <b>${EXPECTED_GITHUB_LOGIN}</b>.`,
    `Your code: <code>${esc(userCode)}</code>`,
    `1. Tap the code to copy it.\n2. Tap the button and sign in.\n3. Enter the code within ${Math.round(expiresInSec / 60)} minutes.`,
  ].join("\n\n");
}

// ── The one open attempt ─────────────────────────────────────────────────────────────────────

interface Open {
  readonly attempt: GithubLoginAttempt;
}

interface Deps {
  readonly client: GithubClientOptions;
  readonly probe: (account: string) => Promise<GithubAccount>;
}

const REAL_DEPS: Deps = { client: {}, probe: (account) => probeGithubAccount(account) };
let current: Open | null = null;
let deps: Deps = REAL_DEPS;

/** Tests only: short timeouts and a fake in-process probe. Pass nothing to restore the real ones. */
export function setGithubLoginDepsForTest(d?: Partial<Deps>): void {
  deps = d ? { ...REAL_DEPS, ...d } : REAL_DEPS;
}

/** Cancel the open attempt, if any. The helper kills its login when the connection closes. */
export function closeGithubLoginAttempt(): void {
  const o = current;
  current = null;
  o?.attempt.close();
}

/** Send quietly. False when Telegram refused. */
async function say(ctx: Context, text: string, extra: Record<string, unknown> = {}): Promise<boolean> {
  try {
    await screenQuiet(() => ctx.reply(text, { parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...extra }));
    return true;
  } catch (err) {
    // allow-failopen: he sees no reply and sends /github again; the caller closes an attempt whose code did not arrive.
    log.warn({ err: String(err) }, "GitHub sign-in message could not be sent");
    return false;
  }
}

// ── /github ──────────────────────────────────────────────────────────────────────────────────

export async function handleGithub(ctx: Context, ownerUserId: string | null): Promise<void> {
  if (!isFounderDm(ctx, ownerUserId)) {
    await say(ctx, REFUSED_TEXT);
    return;
  }
  const [st, bot] = await Promise.all([
    fetchGithubStatus(deps.client),
    deps.probe(BOT_ACCOUNT).catch((err: unknown): GithubAccount => {
      // allow-failopen: shown to him as "the push check got no answer"; the claude-agent line still goes out.
      log.warn({ account: BOT_ACCOUNT, err: String(err) }, "In-process GitHub check failed");
      return { account: BOT_ACCOUNT, login: null, tokenOk: false, push: "error" };
    }),
  ]);
  const routine = st.ok ? st.accounts.find((a) => a.account === ROUTINE_ACCOUNT) : undefined;
  if (!routine) log.warn({ account: ROUTINE_ACCOUNT, reason: "not_answering" }, "GitHub status unavailable");
  log.info({ routine: routine?.push ?? "unknown", bot: bot.push }, "GitHub status checked");
  if (!routine) {
    await say(ctx, `${accountLine(bot)}\n\n${NOT_ANSWERING_TEXT}`);
    return;
  }
  const signedIn = routine.tokenOk && routine.login !== null && routine.push !== "no_token";
  await say(ctx, `${accountLine(routine)}\n${accountLine(bot)}`, {
    reply_markup: { inline_keyboard: [[{ text: signedIn ? "Sign in again" : `Sign in ${ROUTINE_ACCOUNT}`, callback_data: SIGN_IN_DATA }]] },
  });
}

/** Wait for GitHub's verdict in the background, then say it, unless a newer attempt closed this one. */
async function watch(ctx: Context, o: Open): Promise<void> {
  const r: GithubFinal = await o.attempt.result();
  if (current !== o) return;
  closeGithubLoginAttempt();
  if (r.kind === "done") {
    log.info({ account: ROUTINE_ACCOUNT, event: "done", push: r.push }, "GitHub sign-in finished");
    await say(ctx, doneText(r.login, r.push));
    return;
  }
  log.warn({ account: ROUTINE_ACCOUNT, event: "failed", reason: r.reason }, "GitHub sign-in failed");
  await say(ctx, failureText(r.reason));
}

async function begin(ctx: Context): Promise<void> {
  closeGithubLoginAttempt();
  const res = await startGithubLogin(deps.client);
  if (!res.ok) {
    log.warn({ account: ROUTINE_ACCOUNT, event: "failed", reason: res.reason }, "GitHub sign-in could not start");
    await say(ctx, failureText(res.reason));
    return;
  }
  const o: Open = { attempt: res.attempt };
  current = o;
  log.info({ account: ROUTINE_ACCOUNT, event: "code" }, "GitHub sign-in started");
  const sent = await say(ctx, codeText(res.userCode, res.expiresInSec), {
    reply_markup: { inline_keyboard: [[{ text: "Open github.com/login/device", url: GITHUB_DEVICE_URL }]] },
  });
  if (!sent) {
    if (current === o) closeGithubLoginAttempt();
    return;
  }
  // Not awaited: grammy handles updates one at a time, and the verdict can be 15 minutes away.
  watch(ctx, o).catch((err: unknown) => {
    // allow-failopen: `watch` only awaits calls that do not throw; this keeps a surprise from becoming an unhandled rejection.
    log.warn({ err: String(err) }, "GitHub sign-in watch failed");
  });
}

/** False when the payload is not ours, so the next callback handler gets it. */
export async function handleGithubCallback(ctx: Context, ownerUserId: string | null): Promise<boolean> {
  const data = ctx.callbackQuery?.data ?? "";
  if (!data.startsWith(GITHUB_PREFIX)) return false;
  if (!isFounderDm(ctx, ownerUserId)) {
    await ctx.answerCallbackQuery({ text: "Only the founder can sign in, in the private chat." });
    return true;
  }
  if (data !== SIGN_IN_DATA) {
    await ctx.answerCallbackQuery({ text: "That button is out of date." });
    return true;
  }
  await ctx.answerCallbackQuery({ text: "Starting…" });
  await begin(ctx);
  return true;
}
