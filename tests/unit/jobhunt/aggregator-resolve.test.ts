import { describe, expect, it, vi } from "vitest";
import { matchTitle, normCompany, resolveFromBoards } from "../../../src/tools/jobhunt/aggregator-board-match.js";
import { resolveAggregatorRow, type ResolveDeps } from "../../../src/tools/jobhunt/aggregator-resolve.js";
import { resolveEmployerApplyDetailed } from "../../../src/tools/jobhunt/aggregator-apply-url.js";
import type { FreeBoard } from "../../../src/tools/jobhunt/free-boards.js";
import type { FreeCandidate } from "../../../src/tools/jobhunt/free-ats-source.js";

vi.mock("../../../src/infra/logger.js", () => ({
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const board = (name: string, token: string): FreeBoard => ({ name, ats: "greenhouse", token, markets: [] });
const job = (b: FreeBoard, title: string, url: string): FreeCandidate =>
  ({ board: b, externalId: url, title, url, location: "", postedAt: null, description: null }) as FreeCandidate;

const acme = board("Acme B.V.", "acme");
const deps = (over: Partial<ResolveDeps> = {}): ResolveDeps => ({
  redirect: async (url) => ({ url, outcome: "blocked", status: 403 }),
  boards: () => [acme],
  fetchBoard: async () => ({ ok: true, candidates: [job(acme, "Senior Engineer (m/f/d)", "https://boards.greenhouse.io/acme/jobs/1")] }),
  register: vi.fn(async () => undefined),
  ...over,
});
const ROW = { company: "ACME", title: "Senior Engineer", url: "https://himalayas.app/companies/acme/jobs/x" };

describe("T-58 aggregator resolve by employer name", () => {
  it("normalises company names", () => expect(normCompany("Acme B.V.")).toBe(normCompany("ACME")));

  it("T-70: does not take another company's board when only a group/holding word differs", async () => {
    const mercuryInc = board("Mercury Inc", "mercuryinc");
    const fetchJobs = async () => ({ ok: true, candidates: [job(mercuryInc, "Backend Engineer", "https://boards.greenhouse.io/mercuryinc/jobs/1")] });
    expect(normCompany("Mercury Group")).not.toBe(normCompany("Mercury Inc"));
    expect((await resolveFromBoards("Mercury Group", "Backend Engineer", [mercuryInc], fetchJobs)).url).toBeNull();
    expect((await resolveFromBoards("Mercury", "Backend Engineer", [mercuryInc], fetchJobs)).url).toBe("https://boards.greenhouse.io/mercuryinc/jobs/1");
  });

  it("matches only a unique exact title", () => {
    const a = job(acme, "Engineer", "u1");
    expect(matchTitle("engineer", [a])?.url).toBe("u1");
    expect(matchTitle("Engineer", [a, job(acme, "Engineer", "u2")])).toBeNull();
    expect(matchTitle("Staff Engineer", [a])).toBeNull();
  });

  it("resolves a 403 page from the board and records the outcome", async () => {
    const r = await resolveAggregatorRow(ROW, deps());
    expect(r.url).toBe("https://boards.greenhouse.io/acme/jobs/1");
    expect(r.outcome).toMatch(/resolved to boards\.greenhouse\.io.*blocked 403/);
  });

  it("reports blocked 403 + no board match when the employer is unknown", async () => {
    const r = await resolveAggregatorRow({ ...ROW, company: "Nobody" }, deps());
    expect(r).toEqual({ url: null, outcome: "blocked 403; no board match" });
  });

  it("reports no employer link when the page answers without a redirect", async () => {
    const r = await resolveAggregatorRow({ ...ROW, company: "Nobody" }, deps({ redirect: async (url) => ({ url, outcome: "no redirect" }) }));
    expect(r.outcome).toBe("no employer link; no board match");
  });

  it("does not fetch Jobicy but still tries the employer name", async () => {
    const redirect = vi.fn();
    const r = await resolveAggregatorRow({ ...ROW, url: "https://jobicy.com/jobs/1-x" }, deps({ redirect }));
    expect(redirect).not.toHaveBeenCalled();
    expect(r.url).not.toBeNull();
  });

  it("registers the employer board after a redirect resolve", async () => {
    const register = vi.fn(async () => undefined);
    const r = await resolveAggregatorRow(ROW, deps({ register, boards: () => [], redirect: async () => ({ url: "https://jobs.lever.co/newco/abc", outcome: "redirect" }) }));
    expect(r.outcome).toBe("resolved to jobs.lever.co");
    expect(register).toHaveBeenCalledWith(expect.objectContaining({ ats: "lever", token: "newco" }));
  });

  it("an unreadable board is no match, not a throw", async () => {
    const r = await resolveFromBoards("Acme", "Senior Engineer", [acme], async () => { throw new Error("x"); });
    expect(r).toEqual({ url: null, boards: 1 });
  });

  it("redirect resolver names a 403", async () => {
    const f = async () => new Response("", { status: 403 });
    expect(await resolveEmployerApplyDetailed("https://himalayas.app/j/1", f)).toMatchObject({ outcome: "blocked", status: 403 });
  });
});
