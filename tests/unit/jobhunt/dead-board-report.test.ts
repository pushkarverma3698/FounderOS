/** Weekly dead-board report (T-49): revive on 200, stay dead on 404, suggest the same company on another ATS. */
import { describe, it, expect, vi } from "vitest";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DEAD_BOARD_STREAK, BOARD_HEALTH_FILE, loadBoardHealth } from "../../../src/tools/jobhunt/board-health.js";
import { runDeadBoardReport, suggestReplacement } from "../../../src/tools/jobhunt/dead-board-report.js";
import type { FreeBoard } from "../../../src/tools/jobhunt/free-boards.js";
import type { BoardFetch } from "../../../src/tools/jobhunt/free-ats-source.js";

const NOW = new Date("2026-12-07T10:00:00.000Z");
const b = (name: string, ats: FreeBoard["ats"], token: string): FreeBoard => ({ name, ats, token, markets: ["NL"] });
const dead = { streak: DEAD_BOARD_STREAK, first_failed_at: "2026-11-01T00:00:00.000Z", last_probe_at: "2026-11-20T00:00:00.000Z", reason: "HTTP 404" };

async function setup(registry: FreeBoard[], deadKeys: string[]) {
  const root = await mkdtemp(join(tmpdir(), "dead-boards-"));
  await writeFile(join(root, BOARD_HEALTH_FILE), JSON.stringify(Object.fromEntries(deadKeys.map((k) => [k, dead]))));
  const send = vi.fn(async () => undefined);
  const run = (answers: Record<string, BoardFetch["ok"] | 404>) =>
    runDeadBoardReport({
      registry: () => registry,
      health: { root, now: () => NOW },
      send,
      staggerMs: 0,
      fetch: async (board) => {
        const a = answers[`${board.ats}:${board.token}`];
        return a === true ? { ok: true, board, candidates: [] } : { ok: false, board, error: "HTTP 404", status: 404 };
      },
    });
  return { root, send, run };
}

describe("dead board weekly report", () => {
  const acme = b("Acme", "ashby", "acme");
  const acmeGh = b("Acme", "greenhouse", "acme");
  const gone = b("Gone Co", "lever", "gone");
  const live = b("Live", "greenhouse", "live");
  // a healthy greenhouse board answers, so the platform-outage guard does not hide the 404s
  const registry = [acme, acmeGh, gone, live];

  it("revives a dead board that answers 200", async () => {
    const { root, run } = await setup(registry, ["lever:gone"]);
    const report = await run({ "lever:gone": true });
    expect(report.revived).toEqual([gone]);
    expect(report.stillDead).toEqual([]);
    expect((await loadBoardHealth(root))["lever:gone"]).toBeUndefined();
  });

  it("drops a dead board whose replacement is already in the list: not probed, not listed (T-78)", async () => {
    const { root, send, run } = await setup(registry, ["ashby:acme", "lever:gone"]);
    const fetched: string[] = [];
    const report = await runDeadBoardReport({
      registry: () => registry,
      health: { root, now: () => NOW },
      send,
      staggerMs: 0,
      fetch: async (board) => (fetched.push(`${board.ats}:${board.token}`), { ok: false, board, error: "HTTP 404", status: 404 }),
    });
    expect(fetched).toEqual(["lever:gone"]);
    expect(report.superseded.map((d) => [d.board.token, d.replacement])).toEqual([["acme", "greenhouse/acme"]]);
    expect(report.stillDead.map((d) => d.board.token)).toEqual(["gone"]);
    expect(send).toHaveBeenCalledTimes(1);
    const text = (send.mock.calls[0] as unknown as [string])[0];
    expect(text).not.toContain("greenhouse/acme");
    expect(text).not.toContain("Replace in");
    expect(text).toContain("1 still dead with no replacement");
    expect(text).toContain("0 dead boards with a live replacement");
    expect(text).toContain("1 dead board marked replaced");
    expect(text).not.toMatch(/drop the dead row/);
    expect((await loadBoardHealth(root))["ashby:acme"]?.replaced_by).toBe("greenhouse/acme");
  });

  it("T-125: a marked row is never asked again, and a second run reports 0 newly marked", async () => {
    const { root, send, run } = await setup(registry, ["ashby:acme"]);
    await run({});
    const fetched: string[] = [];
    await runDeadBoardReport({ registry: () => registry, health: { root, now: () => NOW }, send, staggerMs: 0, fetch: async (x) => (fetched.push(x.token), { ok: false, board: x, error: "HTTP 404", status: 404 }) });
    expect(fetched).toEqual([]);
    const second = (send.mock.calls[1] as unknown as [string])[0];
    expect(second).toContain("0 dead boards with a live replacement");
    expect(second).not.toContain("marked replaced");
    const { splitBySkip } = await import("../../../src/tools/jobhunt/board-health.js");
    expect(splitBySkip([acme], await loadBoardHealth(root), new Date("2027-06-01T00:00:00Z")).skipped).toEqual([acme]);
  });

  it("T-125: a mark is cleared when its replacement leaves the list, so the row is probed again", async () => {
    const { root, send, run } = await setup(registry, ["ashby:acme"]);
    await run({});
    const fetched: string[] = [];
    await runDeadBoardReport({ registry: () => [acme, live], health: { root, now: () => NOW }, send, staggerMs: 0, fetch: async (x) => (fetched.push(x.token), { ok: false, board: x, error: "HTTP 404", status: 404 }) });
    expect(fetched).toEqual(["acme"]);
    expect((await loadBoardHealth(root))["ashby:acme"]?.replaced_by).toBeUndefined();
  });

  it("keeps a replacement-less dead board dead on 404 and counts it", async () => {
    const { root, run } = await setup(registry, ["lever:gone"]);
    const report = await run({});
    expect(report.stillDead.map((d) => [d.board.token, d.replacement])).toEqual([["gone", undefined]]);
    expect((await loadBoardHealth(root))["lever:gone"]?.streak).toBeGreaterThanOrEqual(DEAD_BOARD_STREAK);
  });

  it("does not suggest a replacement that is itself dead, and sends nothing when no board is dead", async () => {
    expect(suggestReplacement(acme, registry, { "greenhouse:acme": dead })).toBeUndefined();
    const { send, run } = await setup(registry, []);
    expect((await run({})).probed).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("a board whose replacement revives in the same probe is counted as replaced, not 'no replacement' (T-78)", async () => {
    const { send, run } = await setup(registry, ["ashby:acme", "greenhouse:acme"]);
    await run({ "greenhouse:acme": true });
    const text = (send.mock.calls[0] as unknown as [string])[0];
    expect(text).toContain("0 still dead with no replacement");
    expect(text).toContain("0 dead boards with a live replacement");
  });

  it("sends 150 replacement-less dead boards as ONE message with a count, not a list", async () => {
    const many = Array.from({ length: 150 }, (_, i) => b(`Bloom & Wild ${i} <Group>`, "lever", `bloom-and-wild-${i}`));
    const { send, run } = await setup([...many, live], many.map((x) => `lever:${x.token}`));
    await run({});
    expect(send).toHaveBeenCalledTimes(1);
    const text = (send.mock.calls[0] as unknown as [string])[0];
    expect(text.length).toBeLessThanOrEqual(4096);
    expect(text).toContain("150 still dead with no replacement");
  });
});
