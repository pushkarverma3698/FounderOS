/**
 * T-154, through the sweep itself: Arbeitnow re-lists a 2025 vacancy with today's date. Its link leads to the
 * employer's form, whose board states the real date, so the role is stale and must not be screened or stored as new.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";

const recordQueryCost = vi.fn(async (_input: Record<string, unknown>) => undefined);
vi.mock("../../../src/tools/jobhunt/ingest-ledger.js", async (orig) => ({
  ...(await orig<typeof import("../../../src/tools/jobhunt/ingest-ledger.js")>()),
  recordQueryCost: (input: Record<string, unknown>) => recordQueryCost(input),
}));
vi.mock("../../../src/tools/jobhunt/aggregator-apply-url.js", () => ({
  resolveEmployerApplyUrl: async () => "https://acme.recruitee.com/o/backend-engineer/c/new?utm_source=arbeitnow",
}));
const employer = vi.hoisted(() => ({ postedAt: new Date(0) }));
vi.mock("../../../src/tools/jobhunt/free-ats-source.js", async (orig) => ({
  ...(await orig<typeof import("../../../src/tools/jobhunt/free-ats-source.js")>()),
  fetchBoard: async (board: unknown) => ({
    board, ok: true,
    candidates: [{ board, externalId: "9", title: "Backend Engineer", url: "https://acme.recruitee.com/o/backend-engineer", location: "Amsterdam", postedAt: employer.postedAt, description: "text" }],
  }),
}));
vi.mock("../../../src/db/job-queries.js", async (orig) => ({
  ...(await orig<typeof import("../../../src/db/job-queries.js")>()),
  findApplicationByDedupeKey: async () => null,
}));
vi.mock("../../../src/db/job-known-queries.js", () => ({ findKnownPostingRefs: async () => [] }));
vi.mock("../../../src/tools/jobhunt/off-track-record.js", () => ({ recordOffTrackCheck: async () => undefined }));
const ingest = vi.hoisted(() => ({ postings: [] as { url?: string | null; postedAt?: Date | null }[] }));
vi.mock("../../../src/tools/jobhunt/ingest-batch.js", () => ({
  screenBatch: async (postings: typeof ingest.postings) => { ingest.postings.push(...postings); return []; },
}));

import { runFreeIngest } from "../../../src/tools/jobhunt/free-ingest.js";
import { getProfile } from "../../../src/tools/jobhunt/profile-config.js";

const NOW = new Date("2026-12-30T10:00:00Z");
let n = 0;
/** Its own link per test: a listing already dated is remembered for the process. */
const sweep = () => ({
  candidates: [{
    board: { name: "Acme", ats: "greenhouse" as const, token: "aggregator-arbeitnow", markets: ["nl" as never] },
    externalId: "arbeitnow:1", title: "Backend Engineer", url: `https://www.arbeitnow.com/jobs/companies/acme/backend-engineer-${++n}`,
    location: "Amsterdam, Netherlands", postedAt: new Date("2026-12-30T09:30:00Z"), description: "TypeScript, Node.js, PostgreSQL. English-speaking team in Amsterdam.",
  }],
  failures: [], boardsPolled: 1, skippedDead: [],
});

beforeEach(() => { recordQueryCost.mockClear(); ingest.postings.length = 0; });

describe("runFreeIngest and re-listed roles", () => {
  it("counts a re-listed 2025 role as stale and never screens it", async () => {
    employer.postedAt = new Date("2025-05-10T08:00:00Z");
    await runFreeIngest({ sweep: sweep(), now: NOW, profile: getProfile() });
    expect(ingest.postings).toEqual([]);
    expect((recordQueryCost.mock.calls[0]?.[0] as { funnel: { stale: number } }).funnel.stale).toBe(1);
  });

  it("screens a recent one under the employer's date", async () => {
    employer.postedAt = new Date("2026-12-20T08:00:00Z");
    await runFreeIngest({ sweep: sweep(), now: NOW, profile: getProfile() });
    expect(ingest.postings.map((p) => p.postedAt)).toEqual([employer.postedAt]);
  });
});
