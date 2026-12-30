/**
 * T-160: weekly retirement pass. An old note and a newer contradicting one retire the old; two similar notes that are
 * both true stay; run-status notes expire after 14 days; an unsure or failing judge keeps the row.
 */
import { describe, it, expect } from "vitest";
import { findStaleRunStatus, findCandidatePairs, parseVerdict, planRetirements, type RetireRow, type Judge } from "../../../src/db/brain-retire.js";

const day = (n: number) => new Date(Date.UTC(2026, 10, n));
const row = (id: string, d: number, emb: number[], content = "x", project = "founderos", tags: string[] = [], checked: string[] = []): RetireRow => ({ id, project, content, createdAt: day(d), embedding: emb, tags, checked });
const NOW = new Date(Date.UTC(2026, 10, 30));

describe("planRetirements", () => {
  const old = row("old", 1, [1, 0, 0], "Deploy runs on cron at 02:00");
  const fresh = row("new", 20, [1, 0.2, 0], "Deploy now runs after CI on main; the cron is gone");
  const replaces: Judge = async () => "replaced";

  it("retires the old note when a newer one contradicts it, and records what replaced it", async () => {
    const out = await planRetirements([old, fresh], replaces, NOW);
    expect(out.retirements).toEqual([{ id: "old", supersededBy: "new", reason: expect.stringContaining("replaced by a later note") }]);
  });

  it("keeps two similar notes that are both true", async () => {
    const out = await planRetirements([old, fresh], async () => "keep", NOW);
    expect(out.retirements).toEqual([]);
    expect(out.kept).toBe(1);
  });

  it("keeps the row when the judge throws", async () => {
    const out = await planRetirements([old, fresh], async () => { throw new Error("model down"); }, NOW);
    expect(out.retirements).toEqual([]);
  });

  it("never pairs rows of different projects", async () => {
    expect(findCandidatePairs([old, row("o", 20, [1, 0, 0], "x", "oplify")])).toEqual([]);
  });

  it("does not judge rows below the similarity floor", () => {
    expect(findCandidatePairs([old, row("far", 20, [0, 1, 0])])).toEqual([]);
  });

  it("a row that replaced another is not retired later in the same run, whatever the pair order", async () => {
    // old-mid is the closest pair, then mid-fresh: mid replaces old, so fresh must not retire mid.
    const o = row("old", 1, [1, 0, 0]);
    const m = row("mid", 10, [1, 0.01, 0]);
    const f = row("fresh", 20, [1, 0.3, 0]);
    const out = await planRetirements([o, m, f], replaces, NOW);
    expect(out.retirements.map((r) => r.id)).toEqual(["old"]);
    expect(out.retirements[0]!.supersededBy).toBe("mid");
  });

  it("returns KEEP verdicts, and a pair already judged KEEP is skipped so later pairs are reached", async () => {
    const first = await planRetirements([old, fresh], async () => "keep", NOW);
    expect(first.keeps).toEqual([{ olderId: "old", newerId: "new" }]);
    const again = await planRetirements([row("old", 1, [1, 0, 0], "x", "founderos", [], ["new"]), fresh], async () => { throw new Error("must not be asked"); }, NOW);
    expect(again.judged).toBe(0);
    const pairs = findCandidatePairs([row("a", 1, [1, 0, 0], "x", "p", [], ["b"]), row("b", 2, [1, 0, 0]), row("c", 3, [1, 0.1, 0])], 1);
    expect(pairs.map((p) => `${p.older.id}-${p.newer.id}`)).not.toContain("a-b");
  });

  it("a judge error is not recorded as KEEP, so the pair is asked again", async () => {
    const out = await planRetirements([old, fresh], async () => { throw new Error("down"); }, NOW);
    expect(out.keeps).toEqual([]);
  });

  it("stops judging when the time budget is spent", async () => {
    const out = await planRetirements([old, fresh], async () => "keep", NOW, -1);
    expect(out.judged).toBe(0);
    expect(out.cutShort).toBe(true);
  });
});

describe("run-status expiry", () => {
  it("retires run-status notes after 14 days, not before, and not other notes", () => {
    const oldStatus = row("s-old", 1, [0, 0, 1], "Run status: started nothing");
    const newStatus = row("s-new", 25, [0, 0, 1], "Run status: started nothing");
    const recent = row("s-recent", 20, [0, 0, 1], "Run status: PR opened");
    const fact = row("fact", 1, [0, 1, 0], "Postgres is the brain store");
    const tagged = row("tagged", 2, [0, 1, 1], "weekly summary", "founderos", ["run-log"]);
    const out = findStaleRunStatus([oldStatus, newStatus, recent, fact, tagged], NOW);
    expect(out.map((r) => r.id).sort()).toEqual(["s-old", "tagged"]);
    expect(findStaleRunStatus([oldStatus], NOW)).toEqual([]); // the newest status note stays, nothing replaced it
    expect(findStaleRunStatus([row("n", 1, [0, 0, 1], "a durable fact", "founderos", ["status"])], NOW)).toEqual([]);
    expect(out.find((r) => r.id === "s-old")?.supersededBy).toBe("s-new");
  });
});

describe("parseVerdict", () => {
  it("only an explicit REPLACED retires", () => {
    expect(parseVerdict("REPLACED")).toBe("replaced");
    expect(parseVerdict("  replaced.")).toBe("replaced");
    expect(parseVerdict("KEEP")).toBe("keep");
    expect(parseVerdict("not replaced")).toBe("keep");
    expect(parseVerdict("unsure")).toBe("keep");
    expect(parseVerdict("")).toBe("keep");
  });
});
