import { beforeEach, describe, expect, it } from "vitest";
import { buildPlatformHealth, describePlatformError, platformHealthLines } from "../../../src/tools/jobhunt/platform-health.js";
import { noteWorkableAnswers, pickWorkableBoards, resetWorkableRotation, WORKABLE_BOARDS_PER_SWEEP } from "../../../src/tools/jobhunt/workable-rotation.js";

const SLOT = 30 * 60_000;
const T0 = Date.UTC(2026, 11, 30, 12);
const dutch = Array.from({ length: 100 }, (_, i) => ({ ats: "workable" as const, token: `nl${i}`, markets: ["NL"] }));
const british = Array.from({ length: 365 }, (_, i) => ({ ats: "workable" as const, token: `uk${i}`, markets: ["UK"] }));
const ok = (tokens: string[]) => tokens.map((token) => ({ ok: true, board: { ats: "workable", token } }));
const boards = [...british, ...dutch, { ats: "lever" as const, token: "l1", markets: ["NL"] }];

describe("Workable rotation (T-124)", () => {
  beforeEach(() => resetWorkableRotation());

  it("asks only what the budget covers, defers the rest and leaves other platforms alone", () => {
    const { poll, deferred } = pickWorkableBoards(boards, T0);
    expect(poll.filter((b) => b.ats === "workable")).toHaveLength(WORKABLE_BOARDS_PER_SWEEP);
    expect(poll.some((b) => b.token === "l1")).toBe(true);
    expect(deferred).toHaveLength(465 - WORKABLE_BOARDS_PER_SWEEP);
  });

  it("asks every Dutch board each sweep and every other board within 3.5 hours", () => {
    const seen = new Set<string>();
    for (let sweep = 0; sweep < 7; sweep++) {
      const asked = pickWorkableBoards(boards, T0 + sweep * SLOT).poll.filter((b) => b.ats === "workable").map((b) => b.token);
      expect(asked.filter((token) => token.startsWith("nl"))).toHaveLength(100);
      noteWorkableAnswers(ok(asked), boards, T0 + sweep * SLOT);
      for (const token of asked) seen.add(token);
    }
    expect(seen.size).toBe(465);
  });

  it("puts a refused board ahead of the boards that answered", () => {
    const first = pickWorkableBoards(boards, T0).poll.filter((b) => b.token.startsWith("uk")).map((b) => b.token);
    const refused = first[5]!;
    noteWorkableAnswers([...ok(british.map((b) => b.token).filter((token) => token !== refused)), { ok: false, status: 429, board: { ats: "workable", token: refused } }], boards, T0);
    expect(pickWorkableBoards(boards, T0 + SLOT).poll.some((b) => b.token === refused)).toBe(true);
  });

  it("does not let boards that keep erroring take every sweep's slots", () => {
    const seen = new Set<string>();
    for (let sweep = 0; sweep < 7; sweep++) {
      const asked = pickWorkableBoards(boards, T0 + sweep * SLOT).poll.filter((b) => b.token.startsWith("uk")).map((b) => b.token);
      noteWorkableAnswers(asked.map((token) => ({ ok: false, status: 503, board: { ats: "workable", token } })), boards, T0 + sweep * SLOT);
      for (const token of asked) seen.add(token);
    }
    expect(seen.size).toBe(365);
    expect(noteWorkableAnswers([], boards, T0 + 13 * SLOT)).toBe(0);
  });

  it("keeps slots for other markets when Dutch boards alone would fill the sweep", () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ ats: "workable" as const, token: `d${i}`, markets: ["NL"] }));
    expect(pickWorkableBoards([...many, ...british], T0).poll.filter((b) => b.token.startsWith("uk"))).toHaveLength(40);
  });

  it("counts live boards that answered in the last 24 hours, once a full turn has passed", () => {
    const live = ["a", "b", "c"].map((token) => ({ ats: "workable", token }));
    expect(noteWorkableAnswers(ok(["a", "gone"]), live, T0)).toBeUndefined();
    expect(noteWorkableAnswers(ok(["b", "c"]), live, T0 + 12 * SLOT)).toBe(3);
    expect(noteWorkableAnswers([], live, T0 + 24 * 60 * 60_000 + 1)).toBe(2);
  });

  it("reports deferred boards as deferred and judges the day, not one sweep", () => {
    const build = (answered?: number) =>
      buildPlatformHealth(dutch, [], dutch.slice(0, 40).map((board) => ({ board, ok: true, candidates: [1] })), dutch.slice(40).map((board) => ({ board })), { workable: answered })[0]!;
    expect(build(95)).toMatchObject({ failed: 0, deferred: 60, answered24h: 95 });
    const line = (answered?: number) => platformHealthLines([{ ats: "workable", requested: 100, returned: 40, error: describePlatformError(build(answered)) }]);
    expect(line(95)).toEqual([]);
    expect(line()).toEqual([]); // just restarted: all 40 boards asked answered
    expect(line(50)[0]).toContain("only 50 of 100 boards fetched in the last 24 hours (50%)");
  });
});
