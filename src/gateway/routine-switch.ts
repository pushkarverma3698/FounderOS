/**
 * FounderOS — /routines and /focus: list the server's scheduled Claude routines, switch them off and on, focus them
 * ===============================================================================================================
 * The server side is claude-agent-setup `routines/bin/routine-switch` behind /run/routine-switch.sock
 * (routine-switch-client.ts). Its state is a runtime file that claude-routine, routine-dispatch and
 * routine-sweep read when a run would start, so a run already going finishes and nothing new starts.
 * Pausing is reversible and sends nothing as him, so there is no approval card; switching everything off
 * takes one confirm tap. Only his private chat with the bot. Every reply goes out unquiet, so each switch
 * shows in telegram-log; the server writes the audit line (who, when, what).
 */

import type { Context } from "grammy";
import { childLogger } from "../infra/logger.js";
import { isFounderDm } from "./decision-loop.js";
import { fetchRoutines, switchRoutines, type SwitchClientOptions, type SwitchRequest } from "./routine-switch-client.js";
import {
  CONFIRM_OFF_KEYBOARD,
  CONFIRM_OFF_TEXT,
  DEFAULT_FOCUS,
  RS_PREFIX,
  USAGE,
  changeText,
  failText,
  headLine,
  listKeyboard,
  listParts,
  listText,
  parseFocusArg,
  parseRoutinesArg,
  parseTap,
  type DoneOp,
} from "./routine-switch-view.js";

const log = childLogger({ module: "gateway:routine-switch" });

export const REFUSED_TEXT = "Routines can only be switched in my private chat with you.";

let client: SwitchClientOptions = {};
let clock: () => Date = () => new Date();

/** Tests only: a fake socket and a fixed clock. Pass nothing to restore the real ones. */
export function setRoutineSwitchDepsForTest(d?: { client?: SwitchClientOptions; now?: () => Date }): void {
  client = d?.client ?? {};
  clock = d?.now ?? (() => new Date());
}

/** Send one message. False when Telegram refused. */
async function say(ctx: Context, text: string, extra: Record<string, unknown> = {}): Promise<boolean> {
  try {
    await ctx.reply(text, { parse_mode: "HTML", link_preview_options: { is_disabled: true }, ...extra });
    return true;
  } catch (err) {
    // allow-failopen: he sees no reply and sends /routines again; the switch itself already happened or did not.
    log.warn({ err: String(err) }, "Routine switch message could not be sent");
    return false;
  }
}

const who = (ctx: Context): string => `telegram:${ctx.from?.id ?? "?"}`;

/** The list as one message (split under Telegram's limit), the buttons on the last part. */
async function sendList(ctx: Context): Promise<void> {
  const l = await fetchRoutines(client);
  if (!l.ok) {
    log.warn({ reason: l.reason }, "Routine list unavailable");
    await say(ctx, failText(l.reason));
    return;
  }
  const parts = listParts(listText(l, clock()));
  for (const [i, p] of parts.entries()) await say(ctx, p, i === parts.length - 1 ? { reply_markup: listKeyboard(l) } : {});
}

/** Apply one switch and say what changed. */
async function apply(ctx: Context, op: DoneOp, req: SwitchRequest, what = ""): Promise<void> {
  const r = await switchRoutines(req, who(ctx), client);
  if (!r.ok) {
    log.warn({ op, reason: r.reason }, "Routine switch refused");
    await say(ctx, failText(r.reason, what));
    return;
  }
  log.info({ op, what, by: who(ctx), changed: r.changed.length }, "Routines switched");
  await say(ctx, changeText(op, r, clock(), what));
}

export async function handleRoutines(ctx: Context, ownerUserId: string | null): Promise<void> {
  if (!isFounderDm(ctx, ownerUserId)) {
    await say(ctx, REFUSED_TEXT);
    return;
  }
  const arg = parseRoutinesArg(ctx.match?.toString() ?? "");
  if (arg === "list") return sendList(ctx);
  if (arg === "off") {
    await say(ctx, CONFIRM_OFF_TEXT, { reply_markup: CONFIRM_OFF_KEYBOARD });
    return;
  }
  if (arg === "on") return apply(ctx, "on", { op: "on" });
  await say(ctx, USAGE.routines);
}

export async function handleFocus(ctx: Context, ownerUserId: string | null): Promise<void> {
  if (!isFounderDm(ctx, ownerUserId)) {
    await say(ctx, REFUSED_TEXT);
    return;
  }
  const raw = ctx.match?.toString() ?? "";
  const a = parseFocusArg(raw);
  switch (a.kind) {
    case "off":
      return apply(ctx, "unfocus", { op: "unfocus" });
    case "focus":
      return apply(ctx, "focus", { op: "focus", target: a.target, for: a.for }, a.target);
    case "bad":
      await say(ctx, USAGE.focus);
      return;
    case "show": {
      const l = await fetchRoutines(client);
      await say(ctx, l.ok ? `${headLine(l.switch, l.routines, clock())}\n\n${USAGE.focus}` : `${failText(l.reason)}\n\n${USAGE.focus}`);
      return;
    }
  }
}

/** False when the payload is not ours, so the next callback handler gets it. */
export async function handleRoutineSwitchCallback(ctx: Context, ownerUserId: string | null): Promise<boolean> {
  const data = ctx.callbackQuery?.data ?? "";
  if (!data.startsWith(RS_PREFIX)) return false;
  if (!isFounderDm(ctx, ownerUserId)) {
    await ctx.answerCallbackQuery({ text: "Only the founder can switch routines, in the private chat." });
    return true;
  }
  const t = parseTap(data);
  switch (t.kind) {
    case "stale":
      await ctx.answerCallbackQuery({ text: "That button is out of date. Send /routines." });
      return true;
    case "ask-off":
      await ctx.answerCallbackQuery();
      await say(ctx, CONFIRM_OFF_TEXT, { reply_markup: CONFIRM_OFF_KEYBOARD });
      return true;
    case "cancel":
      await ctx.answerCallbackQuery({ text: "Nothing changed." });
      return true;
    case "off":
    case "on":
    case "unfocus":
      await ctx.answerCallbackQuery({ text: "Switching…" });
      await apply(ctx, t.kind, { op: t.kind });
      return true;
    case "pause":
    case "resume":
      await ctx.answerCallbackQuery({ text: "Switching…" });
      await apply(ctx, t.kind, { op: t.kind, name: t.name }, t.name);
      return true;
    case "focus":
      await ctx.answerCallbackQuery({ text: `Focusing for ${DEFAULT_FOCUS}…` });
      await apply(ctx, "focus", { op: "focus", target: t.name, for: DEFAULT_FOCUS }, t.name);
      return true;
  }
}
