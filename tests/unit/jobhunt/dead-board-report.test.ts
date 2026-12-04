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
    const { root, run } = await setup(registry, ["ashby:acme"]);
    const report = await run({ "ashby:acme": true });
    expect(report.revived).toEqual([acme]);
    expect(report.stillDead).toEqual([]);
    expect((await loadBoardHealth(root))["ashby:acme"]).toBeUndefined();
  });

  it("keeps a dead board dead on 404 and lists it with a same-company replacement", async () => {
    const { root, send, run } = await setup(registry, ["ashby:acme", "lever:gone"]);
    const report = await run({ "ashby:acme": 404, "lever:gone": 404 });
    expect(report.revived).toEqual([]);
    expect(report.stillDead.map((d) => [d.board.token, d.replacement])).toEqual([["acme", "greenhouse/acme"], ["gone", undefined]]);
    expect((await loadBoardHealth(root))["ashby:acme"]?.streak).toBeGreaterThanOrEqual(DEAD_BOARD_STREAK);
    const text = (send.mock.calls[0] as unknown as [string])[0];
    expect(text).toContain("ashby/acme (HTTP 404) -&gt; greenhouse/acme");
    expect(text).toContain("No replacement found:");
  });

  it("does not suggest a replacement that is itself dead, and sends nothing when no board is dead", async () => {
    expect(suggestReplacement(acme, registry, { "greenhouse:acme": dead })).toBeUndefined();
    const { send, run } = await setup(registry, []);
    expect((await run({})).probed).toBe(0);
    expect(send).not.toHaveBeenCalled();
  });

  it("sends 150 dead boards as several Telegram-sized, HTML-safe parts", async () => {
    const many = Array.from({ length: 150 }, (_, i) => b(`Bloom & Wild ${i} <Group>`, "lever", `bloom-and-wild-${i}`));
    const { send, run } = await setup([...many, live], many.map((x) => `lever:${x.token}`));
    await run({});
    const parts = send.mock.calls.map((c) => (c as unknown as [string])[0]);
    expect(parts.length).toBeGreaterThan(1);
    for (const p of parts) expect(p.length).toBeLessThanOrEqual(4096);
    const all = parts.join("\n");
    expect(all).toContain("Bloom &amp; Wild 149 &lt;Group&gt;");
    expect(all).not.toMatch(/ & |<Group>/);
  });
});
