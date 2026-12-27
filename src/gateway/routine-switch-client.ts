/**
 * FounderOS — client for the server's routine switch
 * ==================================================
 * The switch is claude-agent-setup `routines/bin/routine-switch serve`, behind /run/routine-switch.sock
 * (routine-switch.socket, group users). One connection is one request and one JSON answer:
 *   {"op":"list"}                                   -> {"ok":true,"event":"list","switch":{…},"routines":[…]}
 *   {"op":"off"|"on"|"unfocus","by":…}              -> {"ok":true,"event":"changed","changed":[[name,before,after]],"switch":{…}}
 *   {"op":"pause"|"resume","name":…,"by":…}         -> same
 *   {"op":"focus","target":…,"for":"8h","by":…}     -> same, plus "routines" (what the target meant) and "until"
 *   any failure                                     -> {"ok":false,"event":"failed","reason":…}
 * Every failure comes back as a typed result: nothing here throws or hangs.
 */

import { openLineChannel } from "./socket-lines.js";

export type RoutineState = "on" | "off" | "paused" | "focused" | "kept" | "focus-paused" | "conf";

export interface RoutineRow {
  readonly name: string;
  readonly state: RoutineState;
  /** Started by routine-dispatch when its tracker has ready rows, not by a fixed timer. */
  readonly dispatch: boolean;
  /** ISO time of the timer's next firing, or null. */
  readonly next: string | null;
  readonly running: boolean;
  readonly last: { readonly result: string; readonly end: string | null } | null;
  /** Ready tracker rows; null = no tracker or the tracker did not answer. */
  readonly ready: number | null;
}

export interface SwitchSummary {
  readonly off: { readonly by: string; readonly at: string } | null;
  readonly focus: { readonly target: string; readonly routines: readonly string[]; readonly until: string | null } | null;
}

export type SwitchFailReason = "bad_request" | "bad_duration" | "unknown_target" | "unknown_routine" | "all_off" | "unavailable" | "not_answering";

export type Change = readonly [name: string, before: RoutineState, after: RoutineState];

export type ListResult = { readonly ok: true; readonly switch: SwitchSummary; readonly routines: readonly RoutineRow[] } | { readonly ok: false; readonly reason: SwitchFailReason };

export type ChangeResult =
  | { readonly ok: true; readonly changed: readonly Change[]; readonly switch: SwitchSummary; readonly routines: readonly string[]; readonly until: string | null }
  | { readonly ok: false; readonly reason: SwitchFailReason };

export type SwitchRequest =
  | { readonly op: "off" | "on" | "unfocus" }
  | { readonly op: "pause" | "resume"; readonly name: string }
  | { readonly op: "focus"; readonly target: string; readonly for: string };

export interface SwitchClientOptions {
  readonly socketPath?: string;
  readonly connectTimeoutMs?: number;
  /** `list` reads every tracker (about 4 s each, in parallel on the server). */
  readonly replyTimeoutMs?: number;
}

const DEFAULTS = { connectTimeoutMs: 5_000, replyTimeoutMs: 90_000 } as const;
const REASONS: ReadonlySet<string> = new Set(["bad_request", "bad_duration", "unknown_target", "unknown_routine", "all_off", "unavailable"]);
const STATES: ReadonlySet<string> = new Set(["on", "off", "paused", "focused", "kept", "focus-paused", "conf"]);

export function routineSwitchSocketPath(env: NodeJS.ProcessEnv = process.env): string {
  return env["ROUTINE_SWITCH_SOCKET"]?.trim() || "/run/routine-switch.sock";
}

const str = (v: unknown): string | null => (typeof v === "string" ? v : null);
const state = (v: unknown): RoutineState | null => (typeof v === "string" && STATES.has(v) ? (v as RoutineState) : null);
const obj = (v: unknown): Record<string, unknown> | null => (typeof v === "object" && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const strings = (v: unknown): string[] => (Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []);

function asRow(v: unknown): RoutineRow | null {
  const o = obj(v);
  const name = str(o?.["name"]);
  const st = state(o?.["state"]);
  if (!o || !name || !st) return null;
  const l = obj(o["last"]);
  const result = str(l?.["result"]);
  const ready = o["ready"];
  return {
    name,
    state: st,
    dispatch: o["dispatch"] === true,
    next: str(o["next"]),
    running: o["running"] === true,
    last: l && result ? { result, end: str(l["end"]) } : null,
    ready: typeof ready === "number" && Number.isFinite(ready) ? ready : null,
  };
}

function asSummary(v: unknown): SwitchSummary {
  const o = obj(v);
  const off = obj(o?.["off"]);
  const f = obj(o?.["focus"]);
  const target = str(f?.["target"]);
  return {
    off: off ? { by: str(off["by"]) ?? "?", at: str(off["at"]) ?? "" } : null,
    focus: f && target ? { target, routines: strings(f["routines"]), until: str(f["until"]) } : null,
  };
}

function asChange(v: unknown): Change | null {
  if (!Array.isArray(v) || v.length !== 3) return null;
  const before = state(v[1]);
  const after = state(v[2]);
  return typeof v[0] === "string" && before && after ? [v[0], before, after] : null;
}

function failReason(v: Record<string, unknown>): SwitchFailReason {
  const r = v["reason"];
  return typeof r === "string" && REASONS.has(r) ? (r as SwitchFailReason) : "unavailable";
}

/** One request, one answer line; null when the switch is missing, silent or sent nonsense. */
async function ask(req: object, opts: SwitchClientOptions): Promise<Record<string, unknown> | null> {
  const o = { ...DEFAULTS, ...opts };
  const ch = await openLineChannel(o.socketPath ?? routineSwitchSocketPath(), o.connectTimeoutMs);
  if (!ch) return null;
  try {
    ch.send(req);
    const line = await ch.next(o.replyTimeoutMs);
    return line.kind === "msg" ? line.value : null;
  } finally {
    ch.close();
  }
}

export async function fetchRoutines(opts: SwitchClientOptions = {}): Promise<ListResult> {
  const v = await ask({ op: "list" }, opts);
  if (!v) return { ok: false, reason: "not_answering" };
  if (v["ok"] !== true) return { ok: false, reason: failReason(v) };
  if (v["event"] !== "list" || !Array.isArray(v["routines"])) return { ok: false, reason: "not_answering" };
  return { ok: true, switch: asSummary(v["switch"]), routines: v["routines"].map(asRow).filter((r): r is RoutineRow => r !== null) };
}

/** `by` is who asked, for the server's audit line ("telegram:<user id>"). */
export async function switchRoutines(req: SwitchRequest, by: string, opts: SwitchClientOptions = {}): Promise<ChangeResult> {
  const v = await ask({ ...req, by }, opts);
  if (!v) return { ok: false, reason: "not_answering" };
  if (v["ok"] !== true) return { ok: false, reason: failReason(v) };
  if (v["event"] !== "changed" || !Array.isArray(v["changed"])) return { ok: false, reason: "not_answering" };
  return {
    ok: true,
    changed: v["changed"].map(asChange).filter((c): c is Change => c !== null),
    switch: asSummary(v["switch"]),
    routines: strings(v["routines"]),
    until: str(v["until"]),
  };
}
