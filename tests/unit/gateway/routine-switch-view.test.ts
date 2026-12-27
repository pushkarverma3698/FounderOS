/** /routines and /focus words and argument parsing: pure functions, fixtures only. */
import { describe, expect, it } from "vitest";
import type { ListResult, RoutineRow } from "../../../src/gateway/routine-switch-client.js";
import {
  changeText,
  failText,
  istTime,
  listKeyboard,
  listParts,
  listText,
  parseFocusArg,
  parseRoutinesArg,
  parseTap,
  rowLine,
} from "../../../src/gateway/routine-switch-view.js";

const NOW = new Date("2026-12-17T06:00:00Z"); // 11:30 IST
const row = (o: Partial<RoutineRow> & { name: string }): RoutineRow => ({ state: "on", dispatch: false, next: null, running: false, last: null, ready: null, ...o });
const list = (rows: RoutineRow[], sw: Partial<Extract<ListResult, { ok: true }>["switch"]> = {}): Extract<ListResult, { ok: true }> => ({
  ok: true,
  switch: { off: null, focus: null, ...sw },
  routines: rows,
});

describe("parseRoutinesArg", () => {
  it("takes nothing, off and on, any case", () => {
    expect(parseRoutinesArg("")).toBe("list");
    expect(parseRoutinesArg(" OFF ")).toBe("off");
    expect(parseRoutinesArg("on")).toBe("on");
  });
  it("refuses anything else", () => {
    expect(parseRoutinesArg("delete all")).toBe("bad");
  });
});

describe("parseFocusArg", () => {
  it("defaults the duration to 8h", () => {
    expect(parseFocusArg("founderos")).toEqual({ kind: "focus", target: "founderos", for: "8h" });
  });
  it("takes a duration and an owner/repo", () => {
    expect(parseFocusArg("pushkarverma3698/FounderOS 90M")).toEqual({ kind: "focus", target: "pushkarverma3698/FounderOS", for: "90m" });
  });
  it("off, and nothing", () => {
    expect(parseFocusArg("off")).toEqual({ kind: "off" });
    expect(parseFocusArg("  ")).toEqual({ kind: "show" });
  });
  it("refuses a lone duration, a bad duration, extra words and odd characters", () => {
    for (const a of ["8h", "founderos 8 hours", "a b c", "rm;ls", "founderos 1y", "off 2h"]) expect(parseFocusArg(a), a).toEqual({ kind: "bad" });
  });
});

describe("parseTap", () => {
  it("reads every button", () => {
    expect(parseTap("rs:p:oplify-api")).toEqual({ kind: "pause", name: "oplify-api" });
    expect(parseTap("rs:r:oplify-api")).toEqual({ kind: "resume", name: "oplify-api" });
    expect(parseTap("rs:f:founderos-jobs")).toEqual({ kind: "focus", name: "founderos-jobs" });
    expect(parseTap("rs:off?")).toEqual({ kind: "ask-off" });
    expect(parseTap("rs:off!")).toEqual({ kind: "off" });
    expect(parseTap("rs:uf")).toEqual({ kind: "unfocus" });
  });
  it("calls anything else stale", () => {
    for (const d of ["rs:", "rs:p:", "rs:p:../x", "rs:z:a", "rs:p:A"]) expect(parseTap(d), d).toEqual({ kind: "stale" });
  });
});

describe("istTime", () => {
  it("shows the clock today and the date otherwise, in IST", () => {
    expect(istTime("2026-12-17T09:30:00Z", NOW)).toBe("15:00");
    expect(istTime("2026-12-18T02:00:00Z", NOW)).toBe("18 Dec 07:30");
    expect(istTime(null, NOW)).toBe("?");
    expect(istTime("nope", NOW)).toBe("?");
  });
});

describe("rowLine", () => {
  it("says state, running, next, last and ready", () => {
    const r = row({ name: "oplify-api", running: true, next: "2026-12-17T09:30:00Z", last: { result: "merged", end: "2026-12-17T05:22:42Z" }, ready: 2 });
    expect(rowLine(r, NOW)).toBe("<b>oplify-api</b>: on · running now · next 15:00 · last merged 10:52 · 2 ready");
  });
  it("a dispatched routine with no runs and an unknown tracker", () => {
    expect(rowLine(row({ name: "agent-setup", dispatch: true, state: "focus-paused" }), NOW)).toBe("<b>agent-setup</b>: paused by focus · starts when work is ready · no runs yet");
  });
});

describe("listText and listKeyboard", () => {
  const rows = [row({ name: "a", running: true }), row({ name: "b", state: "paused" }), row({ name: "c", state: "conf" })];
  it("heads with the count and the focus", () => {
    const t = listText(list(rows, { focus: { target: "a", routines: ["a"], until: "2026-12-17T14:00:00Z" } }), NOW);
    expect(t.split("\n")[0]).toBe("<b>Routines</b>: 1 of 3 on, 1 running now.");
    expect(t).toContain("<b>Focus</b> on a until 19:30 IST. /focus off to end it.");
  });
  it("Pause for on, Resume for paused, nothing for a conf pause, then all off and focus off", () => {
    const k = listKeyboard(list(rows, { focus: { target: "a", routines: ["a"], until: null } })).inline_keyboard;
    expect(k.map((r) => r.map((b) => b.callback_data))).toEqual([["rs:p:a", "rs:f:a"], ["rs:r:b", "rs:f:b"], ["rs:off?", "rs:uf"]]);
  });
  it("all off: one button to switch all on", () => {
    const l = list(rows, { off: { by: "telegram:1", at: "2026-12-17T05:00:00Z" } });
    expect(listKeyboard(l).inline_keyboard).toEqual([[{ text: "Switch all on", callback_data: "rs:on" }]]);
    expect(listText(l, NOW)).toContain("Every routine is off</b> since 10:30");
  });
  it("splits a long list under Telegram's limit on line boundaries", () => {
    const many = Array.from({ length: 80 }, (_, i) => row({ name: `routine-number-${i}`, last: { result: "blocked:needs-a-long-reason", end: null } }));
    const parts = listParts(listText(list(many), NOW));
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(4000);
  });
});

describe("changeText and failText", () => {
  it("groups the changed routines by where they went", () => {
    const t = changeText("focus", { ok: true, changed: [["a", "on", "focused"], ["b", "on", "focus-paused"], ["c", "on", "focus-paused"]], switch: { off: null, focus: null }, routines: ["a"], until: "2026-12-17T14:00:00Z" }, NOW);
    expect(t).toBe("Focus on a until 19:30 IST. Health routines keep running; /focus off ends it early.\nfocused 1: a\npaused by focus 2: b, c");
  });
  it("says when nothing changed", () => {
    expect(changeText("on", { ok: true, changed: [], switch: { off: null, focus: null }, routines: [], until: null }, NOW)).toContain("Nothing changed.");
  });
  it("escapes what he typed", () => {
    expect(failText("unknown_target", "<b>")).toContain("&lt;b&gt;");
  });
});
