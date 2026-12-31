/**
 * T-164: an open hand_off / needs_you row stays in the evening batch, the apply queue and the scoreboard's Waiting line
 * until applied, skipped or expired (30-day posting cap). The fresh-job send keeps its 24 h window.
 * The query is compiled with drizzle's Postgres dialect, so no database is needed.
 */
import { describe, it, expect, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const captured: { where?: SQL; orderBy?: SQL[] } = {};
vi.mock("../../../src/db/client.js", () => {
  const chain = {
    select: () => chain,
    from: () => chain,
    where: (w: SQL) => ((captured.where = w), chain),
    orderBy: (...cols: SQL[]) => ((captured.orderBy = cols), Promise.resolve([])),
  };
  return { getDb: () => chain };
});

const { listWaitingLaneRows, listQueueLaneRows, listRecentQueueLaneRows } = await import("../../../src/db/job-apply-lane-queries.js");
const NOW = new Date("2026-12-31T18:00:00.000Z");
const compile = (q: SQL) => new PgDialect().sqlToQuery(q);

describe("open founder-lane rows", () => {
  it("listWaitingLaneRows has no 24 h cut on apply_lane_at, drops expired, caps posting age at 30 days, ranks best fit first", async () => {
    await listWaitingLaneRows("p1", NOW);
    const { sql, params } = compile(captured.where as SQL);
    expect(sql).not.toContain('"apply_lane_at" >=');
    expect(params).not.toContain("2026-12-30T18:00:00.000Z");
    expect(sql).toContain("coalesce");
    expect(sql).toContain('"liveness"');
    expect(params).toContain("expired");
    expect(params).toContain("2026-12-01T18:00:00.000Z");
    expect(params.some((p) => p instanceof Date)).toBe(false);
    const order = (captured.orderBy ?? []).map((o) => compile(o).sql).join(" | ");
    expect(order).toMatch(/fit_score.* desc nulls last.*apply_lane_at.* desc/);
  });

  it("listQueueLaneRows keeps founder rows open and limits only auto rows to 24 h", async () => {
    await listQueueLaneRows("p1", NOW);
    const { sql, params } = compile(captured.where as SQL);
    expect(params).toContain("2026-12-01T18:00:00.000Z");
    expect(params.some((p) => p instanceof Date)).toBe(false);
    expect(params).toContain("2026-12-30T18:00:00.000Z");
    expect(sql).toContain(" or ");
    expect(params).toContain("auto");
  });

  it("listRecentQueueLaneRows keeps the 24 h window for the fresh-job send", async () => {
    await listRecentQueueLaneRows("p1", NOW);
    const { sql, params } = compile(captured.where as SQL);
    expect(sql).toContain('"apply_lane_at" >=');
    expect(params).toContain("2026-12-30T18:00:00.000Z");
  });
});
