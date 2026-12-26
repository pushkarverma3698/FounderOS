/**
 * FounderOS — /login: sign the server's Claude accounts in from Telegram
 * ======================================================================
 * Spec: docs/plans/2026-12-14-telegram-claude-login.md ("What he sees", "Bot rules"). The server
 * side is the sign-in helper behind claude-login-client.ts.
 *
 * Only his private chat with the bot. One open attempt at a time. The code he pastes, the sign-in
 * link and the email never reach a log: every message of the flow is sent inside screenQuiet, the
 * code check runs before the text handler's "Unhandled text" log and noteFounderText, and the
 * loggers here receive the profile and the reason only.
 */

import type { Context } from "grammy";
import { childLogger } from "../infra/logger.js";
import { screenQuiet } from "../infra/screen-log.js";
import { esc } from "../tools/jobhunt/telegram-format.js";
import { isFounderDm } from "./decision-loop.js";
import {
  fetchAccountStatus,
  startAddAccount,
  startLogin,
  type AccountStatus,
  type ClientOptions,
  type CodeResult,
  type FailReason,
  type LoginAttempt,
  type LoginProfile,
  type StartResult,
} from "./claude-login-client.js";

const log = childLogger({ module: "gateway:claude-login" });

export const LOGIN_PREFIX = "cl:";
export const ACCOUNT_PREFIX = "ac:";
const ADD_HARNESSES = ["claude", "agy", "deepseek"] as const;
/** A pasted code is one token this long or longer while an attempt is open. */
const MIN_CODE_CHARS = 20;
const MIN_KEY_CHARS = 8;
const SLACK_MS = 30_000;
const PROFILE_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

// ── Pure helpers: wording and detection ──────────────────────────────────────────────────────

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** "23 Dec" in Asia/Kolkata; null for a missing or unreadable date. */
export function formatLoginDate(iso: string | null): string | null {
  if (!iso || Number.isNaN(Date.parse(iso))) return null;
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: "Asia/Kolkata", day: "numeric", month: "numeric" }).formatToParts(new Date(iso));
  const day = parts.find((p) => p.type === "day")?.value;
  const month = Number(parts.find((p) => p.type === "month")?.value);
  return day && MONTHS[month - 1] ? `${day} ${MONTHS[month - 1]}` : null;
}

/** https on Claude hosts or accounts.google.com/o/oauth2/ (for Antigravity), no embedded login or custom port. */
export function isTrustedLoginUrl(raw: string): boolean {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    return false;
  }
  if (u.protocol !== "https:" || u.username || u.password || u.port) return false;
  if (u.hostname === "accounts.google.com") return u.pathname.startsWith("/o/oauth2/");
  return ["claude.ai", "claude.com", "console.anthropic.com"].some((h) => u.hostname === h || u.hostname.endsWith(`.${h}`));
}

/** True for one token of at least 20 characters, not a /command or an unrelated link: the code, while an attempt is open. */
export function isCodeToken(text: string, harness = "claude"): boolean {
  const t = text.trim();
  if (t.length < MIN_CODE_CHARS || /\s/.test(t) || t.startsWith("/")) return false;
  if (/^https?:\/\//i.test(t)) return harness === "agy" && t.toLowerCase().startsWith("https://antigravity.google/oauth-callback");
  return true;
}

/** The shape `part#part`, both long: a code even when no attempt is open. */
export function looksLikeCode(text: string): boolean {
  return /^[A-Za-z0-9_-]{15,}#[A-Za-z0-9_-]{15,}$/.test(text.trim());
}

export function parseLoginProfile(arg: string): LoginProfile | null {
  const a = arg.trim().toLowerCase();
  return PROFILE_RE.test(a) ? a : null;
}

export function statusLine(a: AccountStatus, now: Date = new Date()): string {
  const until = formatLoginDate(a.loginExpiresAt);
  const live = a.loggedIn && !(a.loginExpiresAt !== null && Date.parse(a.loginExpiresAt) <= now.getTime());
  const state = !live ? "ended" : until ? `signed in until ${until}` : "signed in";
  const tag = a.harness && a.harness !== "claude" ? ` [${esc(a.harness)}]` : "";
  return `<b>${esc(a.profile)}</b>${tag}${a.email ? ` (${esc(a.email)})` : ""}: ${state}`;
}

export function failureText(reason: FailReason): string {
  switch (reason) {
    case "busy":
      return "Another sign-in for this account is already running. Wait a minute, then send /login again.";
    case "unavailable":
      return "The provider did not give a sign-in link. Send /login again in a minute.";
    case "rejected":
      return "The provider refused that code. Send /login for a new link and paste the new code.";
    case "wrong_account":
      return "You signed in with a different email than this account uses. Nothing was changed. Send /login and use the email I show.";
    case "verification_required":
      return "Google requires account verification for this account before Antigravity can sign in. Verify it in your browser, or use another Google account, then send /login again.";
    case "already_exists":
      return "That account is already signed in. Send /login to re-sign it in, or pick a new name.";
    case "needs_provision":
      return "That Antigravity user is not set up on the server yet. Run agent-agy-provision on the server, then try again.";
    case "expired":
      return "The 10 minutes ran out. Send /login to start again.";
    case "not_saved":
      return "The code worked but the sign-in could not be saved. The old sign-in is still in place. Send /login to try again.";
    case "bad_request":
      return "The server did not understand the request. Send /login to try again.";
    case "not_answering":
      return "The server's sign-in helper is not answering. Try again in a minute.";
  }
}

function plural(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function doneText(r: { loginExpiresAt: string | null; restarted: number; busy: number; harness?: string }): string {
  const until = formatLoginDate(r.loginExpiresAt);
  const head = until ? `Signed in until ${until}.` : "Signed in.";
  if (r.harness && r.harness !== "claude") return head;
  const parts: string[] = [];
  if (r.restarted > 0) parts.push(`${plural(r.restarted, "phone session was", "phone sessions were")} restarted and use the new sign-in.`);
  if (r.busy > 0) parts.push(`${plural(r.busy, "phone session is", "phone sessions are")} in use, so I left ${r.busy === 1 ? "it" : "them"} running. The nightly restart moves ${r.busy === 1 ? "it" : "them"} to the new sign-in.`);
  if (parts.length === 0) parts.push("No phone sessions were running.");
  return [head, ...parts].join(" ");
}

export const REFUSED_TEXT = "Sign-in only works in my private chat with you.";
export const INCOMPLETE_TEXT = "That code looks cut off. Paste the whole code, including the part after the #.";
export const OVER_TEXT = "That sign-in is over. Send /login to start a new one.";
export const SIGNING_IN_TEXT = "Signing in…";
export const DELETE_FAILED_TEXT = "I could not delete your message with the code. Delete it yourself.";
const UNKNOWN_PROFILE_TEXT = "I do not know that account. Send /login to see the list.";

// ── The one open attempt ─────────────────────────────────────────────────────────────────────

interface Open {
  readonly profile: LoginProfile;
  readonly harness: string;
  readonly mode: "code" | "key";
  readonly chatId: number;
  readonly attempt: LoginAttempt;
  readonly timer: NodeJS.Timeout;
  working: boolean;
}

let current: Open | null = null;
let clientOpts: ClientOptions = {};

/** Tests only: shorter timeouts than the real ones, so a silent helper does not take half a minute. */
export function setLoginClientOptionsForTest(opts: ClientOptions): void {
  clientOpts = opts;
}

/** Cancel the open attempt, if any. The helper kills its login when the connection closes. */
export function closeLoginAttempt(): void {
  const o = current;
  current = null;
  if (!o) return;
  clearTimeout(o.timer);
  o.attempt.close();
}

function say(ctx: Context, text: string, extra: Record<string, unknown> = {}): Promise<unknown> {
  return screenQuiet(() => ctx.reply(text, { parse_mode: "HTML", ...extra })).catch((err: unknown) => {
    // allow-failopen: the founder just sees no reply and sends /login again; the helper side is already closed or cancelled.
    log.warn({ err: String(err) }, "Sign-in message could not be sent");
  });
}

/** Delete the message with the code. False when Telegram refused. */
async function deleteCodeMessage(ctx: Context): Promise<boolean> {
  try {
    await screenQuiet(() => ctx.deleteMessage());
    return true;
  } catch (err) {
    // allow-failopen: reported to him ("delete it yourself"); the sign-in itself goes on.
    log.warn({ err: String(err) }, "Code message could not be deleted");
    return false;
  }
}

// ── /login ───────────────────────────────────────────────────────────────────────────────────

async function activateFlow(ctx: Context, fallbackProfile: string, res: StartResult): Promise<void> {
  if (!res.ok) {
    log.warn({ profile: fallbackProfile, reason: res.reason }, "Sign-in could not start");
    await say(ctx, res.reason === "bad_request" ? UNKNOWN_PROFILE_TEXT : failureText(res.reason));
    return;
  }
  const profile = res.profile || fallbackProfile;
  const harness = res.harness ?? "claude";
  const mode = res.mode ?? "code";
  if (mode === "code" && !isTrustedLoginUrl(res.url)) {
    res.attempt.close();
    log.warn({ profile, reason: "untrusted_link" }, "Sign-in link refused");
    await say(ctx, failureText("unavailable"));
    return;
  }
  const chatId = ctx.chat!.id;
  const timer = setTimeout(() => {
    if (current?.attempt === res.attempt) closeLoginAttempt();
  }, res.expiresInSec * 1000 + SLACK_MS);
  timer.unref();
  const open: Open = { profile, harness, mode, chatId, attempt: res.attempt, timer, working: false };
  current = open;
  if (mode === "key") {
    log.info({ profile, event: "key_prompt" }, "API key sign-in started");
    await say(
      ctx,
      `Add <b>${esc(profile)}</b> [${esc(harness)}]\n\nPaste the API key here within ${Math.round(res.expiresInSec / 60)} minutes. I will delete your message immediately.`,
    );
    return;
  }
  log.info({ profile, event: "link" }, "Sign-in started");
  const head = res.email ? `Sign in <b>${esc(profile)}</b> with this email: <b>${esc(res.email)}</b>` : `Sign in <b>${esc(profile)}</b>`;
  await say(
    ctx,
    `${head}\n\n1. Tap the button and sign in.\n2. Copy the code it shows.\n3. Paste the code here within ${Math.round(res.expiresInSec / 60)} minutes.`,
    { reply_markup: { inline_keyboard: [[{ text: "Open the sign-in page", url: res.url }]] }, link_preview_options: { is_disabled: true } },
  );
}

async function begin(ctx: Context, profile: LoginProfile): Promise<void> {
  closeLoginAttempt();
  const res = await startLogin(profile, clientOpts);
  await activateFlow(ctx, profile, res);
}

async function beginAdd(ctx: Context, harness: string, name?: string): Promise<void> {
  if (!(ADD_HARNESSES as readonly string[]).includes(harness) || (name && !PROFILE_RE.test(name))) {
    await say(ctx, "Use /account add claude|agy|deepseek [name], or just /account.");
    return;
  }
  closeLoginAttempt();
  const res = await startAddAccount(harness, name, clientOpts);
  await activateFlow(ctx, name || harness, res);
}

export async function handleAccount(ctx: Context, ownerUserId: string | null): Promise<void> {
  if (!isFounderDm(ctx, ownerUserId)) {
    await say(ctx, REFUSED_TEXT);
    return;
  }
  const parts = (ctx.message?.text ?? "").trim().split(/\s+/).slice(1).map((s) => s.toLowerCase());
  if (parts[0] === "add" && parts[1]) {
    await beginAdd(ctx, parts[1], parts[2]);
    return;
  }
  if (parts[0] && (ADD_HARNESSES as readonly string[]).includes(parts[0])) {
    await beginAdd(ctx, parts[0], parts[1]);
    return;
  }
  await say(ctx, "Which backup account do you want to add?", {
    reply_markup: { inline_keyboard: ADD_HARNESSES.map((h) => [{ text: `Add ${h} account`, callback_data: `${ACCOUNT_PREFIX}${h}` }]) },
  });
}

export async function handleLogin(ctx: Context, ownerUserId: string | null): Promise<void> {
  if (!isFounderDm(ctx, ownerUserId)) {
    await say(ctx, REFUSED_TEXT);
    return;
  }
  const arg = (ctx.message?.text ?? "").trim().split(/\s+/).slice(1).join(" ");
  if (arg) {
    const profile = parseLoginProfile(arg);
    if (!profile) await say(ctx, UNKNOWN_PROFILE_TEXT);
    else await begin(ctx, profile);
    return;
  }
  const st = await fetchAccountStatus(clientOpts);
  if (!st.ok) {
    log.warn({ reason: st.reason }, "Account list unavailable");
    await say(ctx, failureText(st.reason));
    return;
  }
  const known = st.accounts.filter((a) => parseLoginProfile(a.profile));
  if (known.length === 0) {
    await say(ctx, failureText("not_answering"));
    return;
  }
  await say(ctx, `Which account do you want to sign in?\n\n${known.map((a) => statusLine(a)).join("\n")}`, {
    reply_markup: { inline_keyboard: known.map((a) => [{ text: a.profile, callback_data: `${LOGIN_PREFIX}${a.profile}` }]) },
  });
}

/** False when the payload is not ours, so the next callback handler gets it. */
export async function handleLoginCallback(ctx: Context, ownerUserId: string | null): Promise<boolean> {
  const data = ctx.callbackQuery?.data ?? "";
  const isLogin = data.startsWith(LOGIN_PREFIX);
  const isAdd = data.startsWith(ACCOUNT_PREFIX);
  if (!isLogin && !isAdd) return false;
  if (!isFounderDm(ctx, ownerUserId)) {
    await ctx.answerCallbackQuery({ text: "Only the founder can sign in, in the private chat." });
    return true;
  }
  if (isAdd) {
    const harness = data.slice(ACCOUNT_PREFIX.length).trim().toLowerCase();
    if (!(ADD_HARNESSES as readonly string[]).includes(harness)) {
      await ctx.answerCallbackQuery({ text: "That button is out of date." });
      return true;
    }
    await ctx.answerCallbackQuery({ text: "Starting…" });
    await beginAdd(ctx, harness);
    return true;
  }
  const profile = parseLoginProfile(data.slice(LOGIN_PREFIX.length));
  if (!profile) {
    await ctx.answerCallbackQuery({ text: "That button is out of date." });
    return true;
  }
  await ctx.answerCallbackQuery({ text: "Starting…" });
  await begin(ctx, profile);
  return true;
}

// ── The pasted code ──────────────────────────────────────────────────────────────────────────

async function finish(ctx: Context, o: Open, result: CodeResult, deleted: boolean): Promise<void> {
  // A newer /login (or the bot stopping) closed this attempt while the code was out: its answer is moot.
  if (current !== o) {
    if (!deleted) await say(ctx, DELETE_FAILED_TEXT);
    return;
  }
  const tail = deleted ? "" : `\n\n${DELETE_FAILED_TEXT}`;
  if (result.kind === "incomplete") {
    await say(ctx, INCOMPLETE_TEXT + tail);
    return;
  }
  if (current === o) closeLoginAttempt();
  if (result.kind === "done") {
    log.info({ profile: o.profile, event: "done", restarted: result.restarted, busy: result.busy }, "Sign-in finished");
    await say(ctx, doneText(result) + tail);
    return;
  }
  log.warn({ profile: o.profile, event: "failed", reason: result.reason }, "Sign-in failed");
  await say(ctx, failureText(result.reason) + tail);
}

/**
 * Runs before every other text handler. True when the text was a sign-in code (taken, and its message
 * deleted); false for anything else, which goes on to the old handlers untouched.
 */
export async function handleLoginCode(ctx: Context, text: string, ownerUserId: string | null): Promise<boolean> {
  if (!isFounderDm(ctx, ownerUserId)) return false;
  const o = current;
  const mine = o !== null && o.chatId === ctx.chat?.id;
  if (!mine) {
    if (!looksLikeCode(text)) return false;
    const deleted = await deleteCodeMessage(ctx);
    await say(ctx, deleted ? OVER_TEXT : `${OVER_TEXT}\n\n${DELETE_FAILED_TEXT}`);
    return true;
  }
  if (o.mode === "key") {
    const t = text.trim();
    if (t.length < MIN_KEY_CHARS || /\s/.test(t) || t.startsWith("/")) return false;
  } else if (!isCodeToken(text, o.harness)) {
    return false;
  }
  const deleted = await deleteCodeMessage(ctx);
  if (o.working) {
    await say(ctx, "Still signing in. Wait for the answer." + (deleted ? "" : `\n\n${DELETE_FAILED_TEXT}`));
    return true;
  }
  o.working = true;
  await say(ctx, SIGNING_IN_TEXT);
  let result: CodeResult;
  try {
    result = await o.attempt.sendCode(text.trim(), o.mode);
  } catch (err) {
    // allow-failopen: reported to him as "not answering"; the attempt is closed just below.
    log.warn({ profile: o.profile, err: String(err) }, "Sending the code failed");
    result = { kind: "failed", reason: "not_answering" };
  } finally {
    o.working = false;
  }
  await finish(ctx, o, result, deleted);
  return true;
}
