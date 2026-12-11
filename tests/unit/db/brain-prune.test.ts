/**
 * T-73: near-duplicate rule for agent-written brain rows, supersedes= on the write tools, retired docs carrying a Status line.
 */
import { describe, it, expect, vi } from "vitest";
import { readFileSync, readdirSync } from "node:fs";
import { findNearDuplicates, cosine, type PruneRow } from "../../../src/db/brain-prune.js";
import { writeToolIngestOptions } from "../../../src/mcp/brain-write-args.js";
import { declaredDocStatus } from "../../../scripts/sync-turicks-brain.js";

const day = (n: number) => new Date(Date.UTC(2026, 11, n));
const row = (id: string, d: number, emb: number[], memoryType = "note"): PruneRow => ({ id, memoryType, createdAt: day(d), embedding: emb });

describe("findNearDuplicates", () => {
  const a = [1, 0, 0];
  const nearA = [1, 0.1, 0]; // cosine ~0.995
  const farA = [1, 0.5, 0]; // cosine ~0.894

  it("cosine of identical vectors is 1", () => expect(cosine(a, a)).toBeCloseTo(1));

  it("keeps the newest and supersedes the older near-duplicates", () => {
    const out = findNearDuplicates([row("old", 1, a), row("mid", 3, nearA), row("new", 5, a)]);
    expect(out).toEqual([
      { id: "mid", supersededBy: "new" },
      { id: "old", supersededBy: "new" },
    ]);
  });

  it("leaves rows alone when cosine is 0.97 or lower", () => {
    expect(findNearDuplicates([row("x", 1, a), row("y", 2, farA)])).toEqual([]);
  });

  it("leaves rows of a different type or more than 7 days apart", () => {
    expect(findNearDuplicates([row("x", 1, a, "bug"), row("y", 2, a, "note")])).toEqual([]);
    expect(findNearDuplicates([row("x", 1, a), row("y", 9, a)])).toEqual([]);
    expect(findNearDuplicates([row("x", 1, a), row("y", 8, a)])).toHaveLength(1);
  });
});

describe("supersedes on the write tools", () => {
  it("remember and save_decision pass supersedes through; save_bug and blank do not", () => {
    expect(writeToolIngestOptions("remember", { content: "x", supersedes: " abc " })?.supersedes).toBe("abc");
    expect(writeToolIngestOptions("save_decision", { decision: "d", supersedes: "abc" })?.supersedes).toBe("abc");
    expect(writeToolIngestOptions("save_decision", { decision: "d", supersedes: " " })?.supersedes).toBeUndefined();
    expect(writeToolIngestOptions("save_bug", { bug: "b", supersedes: "abc" })?.supersedes).toBeUndefined();
  });

  it("the tool marks the old row after saving", async () => {
    vi.resetModules();
    const supersede = vi.fn(async () => true);
    vi.doMock("../../../src/db/brain-ingest.js", () => ({ brainIngest: async () => ({ id: "new-id" }) }));
    vi.doMock("../../../src/db/brain-prune.js", () => ({ supersedeMemory: supersede }));
    vi.doMock("../../../src/db/rag-search.js", () => ({ searchBrain: vi.fn() }));
    vi.doMock("../../../src/db/client.js", () => ({ db: {} }));
    const { callBrainTool } = await import("../../../src/mcp/brain-tools.js");
    const res = await callBrainTool("save_decision", { decision: "d", project: "founderos", supersedes: "old-id" });
    expect(supersede).toHaveBeenCalledWith("old-id", "new-id");
    expect(res?.content[0]?.text).toContain("Marked old-id SUPERSEDED");
  });
});

describe("retired-era docs", () => {
  it("OpenDots and 2026-10-07 pipeline session notes and the OpenDots plan declare SUPERSEDED", () => {
    const files = [
      ...readdirSync("docs/sessions").filter((f) => /opendots|^2026-10-07-pipeline-/.test(f)).map((f) => `docs/sessions/${f}`),
      "docs/plans/2026-10-10-opendots-migration.md",
    ];
    expect(files.length).toBeGreaterThanOrEqual(16);
    for (const f of files) expect(declaredDocStatus(readFileSync(f, "utf8")), f).toBe("SUPERSEDED");
  });
});
