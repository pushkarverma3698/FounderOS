/**
 * Regression (T-66): `listLaneCandidates` must bind no raw Date.
 *
 * PR 1441 (T-51) added `sql\`${anchor} >= ${postedCutoff}\``. A raw `sql`
 * template has no column context, so postgres.js gets the Date untyped and
 * throws on every call. Shadow apply laned 0 rows from the 2026-12-04 07:51 UTC
 * deploy on (9-29 a day before). Same class as 44c2fd7d (applyQueueFreshnessSql).
 *
 * The query is compiled with drizzle's Postgres dialect, so no database is needed.
 */

import { describe, it, expect, vi } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import type { SQL } from "drizzle-orm";

const captured: { where?: SQL; orderBy?: SQL[]; set?: Record<string, unknown> } = {};

vi.mock("../../../src/db/client.js", () => {
  const chain = {
    select: () => chain,
    from: () => chain,
    update: () => chain,
    set: (v: Record<string, unknown>) => {
      captured.set = v;
      return chain;
    },
    where: (w: SQL) => {
      captured.where = w;
      return chain;
    },
    orderBy: (...cols: SQL[]) => {
      captured.orderBy = cols;
      return chain;
    },
    returning: async () => [{ id: "row-1" }],
    limit: async () => [],
  };
  return { getDb: () => chain };
});

const { listLaneCandidates, listUntailoredLaneRows, clearStaleTailorNotes } = await import("../../../src/db/job-apply-lane-queries.js");

describe("listLaneCandidates bound parameters", () => {
  it("binds every cutoff as a string or column-typed value, never a raw Date", async () => {
    await listLaneCandidates("profile-1", new Date("2026-12-05T06:00:00.000Z"));
    expect(captured.where).toBeDefined();
    const { sql, params } = new PgDialect().sqlToQuery(captured.where as SQL);
    expect(params.some((p) => p instanceof Date)).toBe(false);
    // The 7-day posting cutoff is bound as ISO text and cast in SQL.
    expect(params).toContain("2026-11-28T06:00:00.000Z");
    expect(sql).toContain("::timestamptz");
  });

  it("T-158: a live row may be up to 30 days old, any other liveness 7", async () => {
    await listLaneCandidates("profile-1", new Date("2026-12-30T06:00:00.000Z"));
    const { sql, params } = new PgDialect().sqlToQuery(captured.where as SQL);
    expect(params.some((p) => p instanceof Date)).toBe(false);
    expect(params).toContain("2026-12-23T06:00:00.000Z");
    expect(params).toContain("2026-11-30T06:00:00.000Z");
    expect(params).toContain("live");
    expect(sql).toMatch(/"liveness" = \$\d+ and coalesce/);
  });
});

describe("listUntailoredLaneRows (T-128)", () => {
  it("T-161: also queues CVs built by older code, after everything else", async () => {
    await listUntailoredLaneRows("profile-1", new Date("2026-12-31T06:00:00.000Z"), 20);
    const { sql, params } = new PgDialect().sqlToQuery(captured.where as SQL);
    expect(params).toEqual(expect.arrayContaining(['%"tailored":true%', '%"cvFormat":2%', '%"rebuild":"%']));
    expect(sql).toContain("not like");
    expect(new PgDialect().sqlToQuery(captured.orderBy![0] as SQL).sql).toMatch(/then 0 when .* then 2 else 1/);
  });

  it("re-picks open chain-down failed rows within 7 days alongside untailored 24h rows", async () => {
    await listUntailoredLaneRows("profile-1", new Date("2026-12-25T06:00:00.000Z"), 20);
    expect(captured.where).toBeDefined();
    const { sql, params } = new PgDialect().sqlToQuery(captured.where as SQL);
    expect(params.some((p) => p instanceof Date)).toBe(false);
    expect(params).toContain("auto");
    expect(params).toContain('%"tailor":"failed LLM invocation failed%');
    expect(params).toContain("LLM invocation failed%");
    expect(params).toContain("2026-12-18T06:00:00.000Z");
    expect(sql).toContain("tailor_status");
    expect(sql).toContain("tailor_note");
    expect(captured.orderBy).toHaveLength(2);
    const firstOrderSql = new PgDialect().sqlToQuery(captured.orderBy![0]!).sql;
    expect(firstOrderSql).toMatch(/case when .*ats_json.* is null then 0 when .* then 2 else 1 end/i);
  });
});

describe("clearStaleTailorNotes (T-128)", () => {
  it("clears only stale chain-down notes on rows whose CV was actually tailored, without touching updated_at", async () => {
    const count = await clearStaleTailorNotes();
    expect(count).toBe(1);
    expect(captured.set).toEqual({ tailor_note: null });
    expect(captured.where).toBeDefined();
    const { sql, params } = new PgDialect().sqlToQuery(captured.where as SQL);
    expect(params.some((p) => p instanceof Date)).toBe(false);
    expect(sql).toContain("tailor_status");
    expect(sql).toContain("tailor_note");
    expect(sql).toContain("ats_json");
    expect(params).toContain("tailored");
    expect(params).toContain("LLM invocation failed%");
    expect(params).toContain('%"tailored":true%');
  });
});
