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

const captured: { where?: SQL } = {};

vi.mock("../../../src/db/client.js", () => {
  const chain = {
    select: () => chain,
    from: () => chain,
    where: (w: SQL) => {
      captured.where = w;
      return chain;
    },
    orderBy: () => chain,
    limit: async () => [],
  };
  return { getDb: () => chain };
});

const { listLaneCandidates } = await import("../../../src/db/job-apply-lane-queries.js");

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
});
