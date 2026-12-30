/** T-154: an aggregator re-lists an old role with today's date; the employer's own date must win. */
import { describe, expect, it, vi } from "vitest";
const recordRowUrl = vi.hoisted(() => vi.fn(async () => undefined));
vi.mock("../../../src/db/job-apply-lane-queries.js", () => ({ recordRowUrl }));
const boardRead = vi.hoisted(() => ({ result: { ok: false } as { ok: boolean; candidates?: unknown[] } }));
vi.mock("../../../src/tools/jobhunt/free-ats-source.js", async (orig) => ({
  ...(await orig<typeof import("../../../src/tools/jobhunt/free-ats-source.js")>()),
  fetchBoard: async () => boardRead.result,
}));

import { employerPostedAt, placeWithEmployer, postingKey, storeEmployerUrl, type EmployerDateDeps } from "../../../src/tools/jobhunt/employer-posting-date.js";
import type { FreeCandidate } from "../../../src/tools/jobhunt/free-ats-source.js";
import { getProfile } from "../../../src/tools/jobhunt/profile-config.js";

const NOW = new Date("2026-12-30T10:00:00Z");
const LISTING = "https://www.arbeitnow.com/jobs/companies/acme/backend-engineer-1";
const FORM = "https://acme.recruitee.com/o/backend-engineer/c/new?utm_source=arbeitnow";
const PAGE = "https://acme.recruitee.com/o/backend-engineer";

const listing = (over: Partial<FreeCandidate> = {}): FreeCandidate => ({
  board: { name: "Acme", ats: "greenhouse", token: "aggregator-arbeitnow", markets: [] },
  externalId: "arbeitnow:1", title: "Backend Engineer", url: LISTING, location: "Amsterdam, Netherlands",
  postedAt: new Date("2026-12-30T09:30:00Z"), description: "text", ...over,
});
const onBoard = (postedAt: string | null, over: Partial<FreeCandidate> = {}): FreeCandidate =>
  listing({ board: { name: "Acme", ats: "recruitee", token: "acme", markets: [] }, url: PAGE, postedAt: postedAt ? new Date(postedAt) : null, ...over });
const deps = (jobs: FreeCandidate[], over: Partial<EmployerDateDeps> = {}): EmployerDateDeps => ({
  resolve: vi.fn(async () => FORM), fetchBoard: vi.fn(async () => ({ ok: true, candidates: jobs })), memo: new Map(), ...over,
});
const place = (rows: FreeCandidate[], d: EmployerDateDeps) => placeWithEmployer(rows, NOW, undefined, getProfile(), d);

describe("placeWithEmployer", () => {
  it("drops a role the employer published in May 2025 though the aggregator says today", async () => {
    expect(await place([listing()], deps([onBoard("2025-05-10T08:00:00Z")]))).toEqual({ kept: [], stale: 1 });
  });

  it("keeps a recent role with the employer's link and the employer's date", async () => {
    const out = await place([listing()], deps([onBoard("2026-12-20T08:00:00Z")]));
    expect(out.stale).toBe(0);
    expect(out.kept).toEqual([listing({ url: FORM, postedAt: new Date("2026-12-20T08:00:00Z") })]);
  });

  it.each([
    ["the board cannot be read", { fetchBoard: async () => ({ ok: false }) }],
    ["the board read throws", { fetchBoard: async () => { throw new Error("down"); } }],
    ["the posting is not on the board", { fetchBoard: async () => ({ ok: true, candidates: [] }) }],
    ["the posting has no date", { fetchBoard: async () => ({ ok: true, candidates: [onBoard(null)] }) }],
  ])("keeps the row and its own date when %s", async (_why, over) => {
    expect(await place([listing()], deps([], over))).toEqual({ kept: [listing({ url: FORM })], stale: 0 });
  });

  it("reads no board for a row whose link did not change", async () => {
    const d = deps([], { resolve: async (u) => u });
    expect((await place([listing()], d)).kept).toEqual([listing()]);
    expect(d.fetchBoard).not.toHaveBeenCalled();
  });

  it("reads a board once per pass, and asks nothing again for a listing it already dated", async () => {
    const d = deps([onBoard("2025-05-10T08:00:00Z")]);
    await place([listing(), listing({ url: `${LISTING}-b` })], d);
    expect(d.fetchBoard).toHaveBeenCalledTimes(1);
    expect(await place([listing()], d)).toEqual({ kept: [], stale: 1 });
    expect(d.resolve).toHaveBeenCalledTimes(2);
  });
});

describe("employerPostedAt", () => {
  it("matches by link before title, so two roles with one title are not mixed up", async () => {
    const jobs = [onBoard("2026-01-01T00:00:00Z", { url: `${PAGE}-2` }), onBoard("2026-12-29T00:00:00Z")];
    expect(await employerPostedAt(FORM, { company: "Acme" }, async () => ({ ok: true, candidates: jobs }))).toEqual(new Date("2026-12-29T00:00:00Z"));
  });

  it("does not read a Workday tenant for one date", async () => {
    const read = vi.fn(async () => ({ ok: true, candidates: [] }));
    expect(await employerPostedAt("https://acme.wd3.myworkdayjobs.com/en-US/Careers/job/Amsterdam/Engineer_R1", { company: "Acme" }, read)).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it("a query string, a trailing slash and the form path do not make another posting", () => {
    expect(postingKey(FORM)).toBe(postingKey(`${PAGE}/`));
    expect(postingKey("https://jobs.lever.co/acme/1/apply")).toBe(postingKey("https://jobs.lever.co/acme/1?lever-source=x"));
  });
});

describe("storeEmployerUrl (a stored row resolved later)", () => {
  it("stores the employer's date with the link", async () => {
    boardRead.result = { ok: true, candidates: [onBoard("2026-11-17T09:40:51Z")] };
    await storeEmployerUrl("r1", FORM, "resolved");
    expect(recordRowUrl).toHaveBeenLastCalledWith("r1", FORM, "resolved", new Date("2026-11-17T09:40:51Z"));
  });

  it("stores the link alone when the board cannot be read", async () => {
    boardRead.result = { ok: false };
    await storeEmployerUrl("r1", FORM, "resolved");
    expect(recordRowUrl).toHaveBeenLastCalledWith("r1", FORM, "resolved", undefined);
  });
});
