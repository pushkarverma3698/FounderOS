/**
 * FounderOS — /routines and /focus: argument parsing and the words he reads (pure, no I/O)
 * =========================================================================================
 * routine-switch.ts does the talking; this file turns the switch's answers into one Telegram message
 * with buttons, and his typed arguments into a request. Times are IST, the zone he lives in.
 */

import { esc, splitForTelegram } from "../tools/jobhunt/telegram-format.js";
import type { Change, ChangeResult, ListResult, RoutineRow, RoutineState, SwitchFailReason, SwitchSummary } from "./routine-switch-client.js";

export const RS_PREFIX = "rs:";
export const DEFAULT_FOCUS = "8h";
/** Same shapes the server accepts: a routine, repo or prefix; a duration of minutes, hours or days. */
const TARGET_SHAPE = /^[A-Za-z0-9_./-]{1,100}$/;
const DURATION_SHAPE = /^\d{1,4}[mhd]$/;
const NAME_SHAPE = /^[a-z0-9][a-z0-9-]{0,58}$/;

// ── Arguments ────────────────────────────────────────────────────────────────────────────────

export type RoutinesArg = "list" | "off" | "on" | "bad";

export function parseRoutinesArg(arg: string): RoutinesArg {
  const a = arg.trim().toLowerCase();
  if (a === "") return "list";
  if (a === "off" || a === "on") return a;
  return "bad";
}

export type FocusArg = { readonly kind: "show" } | { readonly kind: "off" } | { readonly kind: "focus"; readonly target: string; readonly for: string } | { readonly kind: "bad" };

/** "/focus founderos 8h", "/focus oplify", "/focus off". A lone duration or extra words are "bad". */
export function parseFocusArg(arg: string): FocusArg {
  const words = arg.trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return { kind: "show" };
  const [target, dur, ...rest] = words as [string, string | undefined, ...string[]];
  if (rest.length > 0) return { kind: "bad" };
  if (target.toLowerCase() === "off") return dur === undefined ? { kind: "off" } : { kind: "bad" };
  if (!TARGET_SHAPE.test(target) || DURATION_SHAPE.test(target.toLowerCase())) return { kind: "bad" };
  const d = (dur ?? DEFAULT_FOCUS).toLowerCase();
  return DURATION_SHAPE.test(d) ? { kind: "focus", target, for: d } : { kind: "bad" };
}

export type Tap =
  | { readonly kind: "pause" | "resume" | "focus"; readonly name: string }
  | { readonly kind: "ask-off" | "off" | "on" | "unfocus" | "cancel" }
  | { readonly kind: "stale" };

export function parseTap(data: string): Tap {
  const rest = data.slice(RS_PREFIX.length);
  const simple: Record<string, Tap> = { "off?": { kind: "ask-off" }, "off!": { kind: "off" }, on: { kind: "on" }, uf: { kind: "unfocus" }, x: { kind: "cancel" } };
  if (simple[rest]) return simple[rest];
  const m = /^([prf]):(.+)$/.exec(rest);
  if (!m || !NAME_SHAPE.test(m[2]!)) return { kind: "stale" };
  return { kind: m[1] === "p" ? "pause" : m[1] === "r" ? "resume" : "focus", name: m[2]! };
}

// ── Words ────────────────────────────────────────────────────────────────────────────────────

const IST = "Asia/Kolkata";

/** "15:00" today (IST), else "18 Dec 15:00". */
export function istTime(iso: string | null, now: Date): string {
  if (!iso) return "?";
  const t = new Date(iso);
  if (Number.isNaN(t.getTime())) return "?";
  const day = (d: Date): string => new Intl.DateTimeFormat("en-GB", { timeZone: IST, day: "numeric", month: "short" }).format(d);
  const hm = new Intl.DateTimeFormat("en-GB", { timeZone: IST, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(t);
  return day(t) === day(now) ? hm : `${day(t)} ${hm}`;
}

const STATE_WORD: Record<RoutineState, string> = {
  on: "on",
  off: "off",
  paused: "paused",
  focused: "focused",
  kept: "on (health)",
  "focus-paused": "paused by focus",
  conf: "paused in its conf",
};

export function rowLine(r: RoutineRow, now: Date): string {
  const parts = [`<b>${esc(r.name)}</b>: ${STATE_WORD[r.state]}`];
  if (r.running) parts.push("running now");
  parts.push(r.dispatch ? "starts when work is ready" : r.next ? `next ${istTime(r.next, now)}` : "no timer");
  parts.push(r.last ? `last ${esc(r.last.result)} ${istTime(r.last.end, now)}` : "no runs yet");
  if (r.ready !== null) parts.push(`${r.ready} ready`);
  return parts.join(" · ");
}

export function headLine(s: SwitchSummary, rows: readonly RoutineRow[], now: Date): string {
  if (s.off) return `<b>Every routine is off</b> since ${istTime(s.off.at, now)}. A run already going finishes. /routines on to resume.`;
  const live = rows.filter((r) => r.running).length;
  const on = rows.filter((r) => r.state === "on" || r.state === "focused" || r.state === "kept").length;
  const head = `<b>Routines</b>: ${on} of ${rows.length} on, ${live} running now.`;
  if (!s.focus) return head;
  const until = s.focus.until ? `until ${istTime(s.focus.until, now)} IST` : "until /focus off";
  return `${head}\n<b>Focus</b> on ${esc(s.focus.routines.join(", "))} ${until}. /focus off to end it.`;
}

export function listText(l: Extract<ListResult, { ok: true }>, now: Date): string {
  return [headLine(l.switch, l.routines, now), "", ...l.routines.map((r) => rowLine(r, now))].join("\n");
}

/** Telegram's limit per message; the buttons go on the last part. */
export function listParts(text: string): string[] {
  return splitForTelegram(text, 4000);
}

type Button = { readonly text: string; readonly callback_data: string };

export function listKeyboard(l: Extract<ListResult, { ok: true }>): { inline_keyboard: Button[][] } {
  if (l.switch.off) return { inline_keyboard: [[{ text: "Switch all on", callback_data: `${RS_PREFIX}on` }]] };
  const rows: Button[][] = l.routines
    .filter((r) => r.state !== "conf")
    .map((r) => [
      r.state === "paused" ? { text: `Resume ${r.name}`, callback_data: `${RS_PREFIX}r:${r.name}` } : { text: `Pause ${r.name}`, callback_data: `${RS_PREFIX}p:${r.name}` },
      { text: "Focus", callback_data: `${RS_PREFIX}f:${r.name}` },
    ]);
  const last: Button[] = [{ text: "Switch all off", callback_data: `${RS_PREFIX}off?` }];
  if (l.switch.focus) last.push({ text: "Focus off", callback_data: `${RS_PREFIX}uf` });
  return { inline_keyboard: [...rows, last] };
}

export const CONFIRM_OFF_TEXT = "Switch every routine off? Runs already going finish; nothing new starts until /routines on.";
export const CONFIRM_OFF_KEYBOARD = {
  inline_keyboard: [[{ text: "Switch all off", callback_data: `${RS_PREFIX}off!` }, { text: "Cancel", callback_data: `${RS_PREFIX}x` }]],
};

const ROUTINES_USAGE = "/routines lists them. /routines off switches all off, /routines on all back on.";
const FOCUS_USAGE = "/focus <routine or repo> [8h] gives every slot to it (90m, 8h, 2d; default 8h). /focus off ends it.";
export const USAGE = { routines: ROUTINES_USAGE, focus: FOCUS_USAGE } as const;

/** Names grouped by where they went: "paused 9: a, b · on 1: c". */
function grouped(changed: readonly Change[]): string {
  const by = new Map<string, string[]>();
  for (const [n, , after] of changed) by.set(STATE_WORD[after], [...(by.get(STATE_WORD[after]) ?? []), n]);
  return [...by].map(([w, ns]) => `${w} ${ns.length}: ${esc(ns.join(", "))}`).join("\n");
}

export type DoneOp = "off" | "on" | "pause" | "resume" | "focus" | "unfocus";

export function changeText(op: DoneOp, r: Extract<ChangeResult, { ok: true }>, now: Date, name = ""): string {
  const moved = r.changed.length ? grouped(r.changed) : "Nothing changed.";
  switch (op) {
    case "off":
      return `Every routine is off. Runs already going finish; nothing new starts.\n${moved}`;
    case "on":
      return `Every routine is back on (pauses and focus cleared).\n${moved}`;
    case "pause":
      return `Paused ${esc(name)}. A run already going finishes.\n${moved}`;
    case "resume":
      return `Resumed ${esc(name)}.\n${moved}`;
    case "focus": {
      const until = r.until ? `until ${istTime(r.until, now)} IST` : "until /focus off";
      return `Focus on ${esc(r.routines.join(", "))} ${until}. Health routines keep running; /focus off ends it early.\n${moved}`;
    }
    case "unfocus":
      return `Focus ended: every routine is back to how it was before.\n${moved}`;
  }
}

export function failText(reason: SwitchFailReason, what = ""): string {
  switch (reason) {
    case "unknown_target":
      return `No routine or repo called "${esc(what)}". /routines shows the names.`;
    case "unknown_routine":
      return `No routine called "${esc(what)}". /routines shows the names.`;
    case "bad_duration":
      return "That duration is not one I take: 90m, 8h or 2d, at most 7d.";
    case "all_off":
      return "Every routine is off. /routines on first, then pause the ones you want off.";
    case "bad_request":
      return "The switch did not understand that. Send /routines to try again.";
    case "not_answering":
    case "unavailable":
      return "The server's routine switch is not answering. Nothing was changed. Send /routines again in a minute.";
  }
}
