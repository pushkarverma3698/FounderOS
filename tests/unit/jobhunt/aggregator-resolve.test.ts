import { describe, expect, it, vi } from "vitest";
import { matchTitle, normCompany, resolveFromBoards } from "../../../src/tools/jobhunt/aggregator-board-match.js";
import { slugGuesses } from "../../../src/tools/jobhunt/aggregator-name-guess.js";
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
  fetchBoard: async (b) => b.token !== "acme" ? { ok: true, candidates: [] } : ({ ok: true, candidates: [job(acme, "Senior Engineer (m/f/d)", "https://boards.greenhouse.io/acme/jobs/1")] }),
  register: vi.fn(async () => undefined),
  ...over,
});
const ROW = { company: "ACME", title: "Senior Engineer", url: "https://himalayas.app/companies/acme/jobs/x" };
const NOBODY = { company: "Nobody", title: "Senior Engineer", url: "https://himalayas.app/companies/nobody/jobs/x" };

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
    const r = await resolveAggregatorRow(NOBODY, deps());
    expect(r).toEqual({ url: null, outcome: "blocked 403; no board match" });
  });

  it("reports no employer link when the page answers without a redirect", async () => {
    const r = await resolveAggregatorRow(NOBODY, deps({ redirect: async (url) => ({ url, outcome: "no redirect" }) }));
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

  describe("name guess (employer not in the registry)", () => {
    const VEL = { company: "Velsera", title: "VP, Software Engineering- Clinical", url: "https://himalayas.app/companies/velsera/jobs/vp-software-engineering-clinical" };
    const wk = (b: FreeBoard, title: string, employer: string | undefined = "Velsera") => ({ ok: true as const, ...(employer ? { employer } : {}), candidates: [job(b, title, "https://apply.workable.com/velsera/j/ABC/")] });

    it("resolves through a guessed workable board and registers it", async () => {
      const register = vi.fn(async () => undefined);
      const r = await resolveAggregatorRow(VEL, deps({
        register,
        fetchBoard: async (b) => (b.ats === "workable" && b.token === "velsera" ? wk(b, "VP, Software Engineering- Clinical") : { ok: true, candidates: [] }),
      }));
      expect(r.url).toBe("https://apply.workable.com/velsera/j/ABC/");
      expect(r.outcome).toMatch(/by name guess/);
      expect(register).toHaveBeenCalledWith(expect.objectContaining({ ats: "workable", token: "velsera" }));
    });

    it("a guessed board with 0 postings or another title does not resolve", async () => {
      const register = vi.fn(async () => undefined);
      const r = await resolveAggregatorRow(VEL, deps({ register, fetchBoard: async (b) => (b.ats === "workable" ? wk(b, "Accountant") : { ok: true, candidates: [] }) }));
      expect(r.url).toBeNull();
      expect(register).not.toHaveBeenCalled();
    });

    it("a guessed board that belongs to another employer is no match and is not registered", async () => {
      const register = vi.fn(async () => undefined);
      const r = await resolveAggregatorRow(VEL, deps({ register, fetchBoard: async (b) => (b.ats === "workable" && b.token === "velsera" ? wk(b, "VP, Software Engineering- Clinical", "Velsera Pharma Staffing") : { ok: true, candidates: [] }) }));
      expect(r.url).toBeNull();
      expect(register).not.toHaveBeenCalled();
    });

    it("a guessed board that reports no employer name is skipped", async () => {
      const r = await resolveAggregatorRow(VEL, deps({ fetchBoard: async (b) => (b.ats === "workable" ? wk(b, "VP, Software Engineering- Clinical", "") : { ok: true, candidates: [] }) }));
      expect(r.url).toBeNull();
    });

    it("the employer name compares through normCompany (legal suffix, case)", async () => {
      const r = await resolveAggregatorRow(VEL, deps({ fetchBoard: async (b) => (b.ats === "workable" && b.token === "velsera" ? wk(b, "VP, Software Engineering- Clinical", "VELSERA, Inc.") : { ok: true, candidates: [] }) }));
      expect(r.url).toBe("https://apply.workable.com/velsera/j/ABC/");
    });

    it("tries the hyphenated slug guess within the cap", async () => {
      const seen: string[] = [];
      await resolveAggregatorRow({ company: "Acme Labs", title: "X", url: "https://himalayas.app/companies/other-slug/jobs/x" }, deps({ fetchBoard: async (b) => { seen.push(b.token); return { ok: false }; } }));
      expect(new Set(seen)).toEqual(new Set(["other-slug", "acmelabs", "acme-labs"]));
    });

    it("caps guessed fetches per row", async () => {
      const fetchBoard = vi.fn(async () => ({ ok: false as const }));
      await resolveAggregatorRow({ company: "Some Long-Name Co", title: "X", url: "https://himalayas.app/companies/other-slug/jobs/x" }, deps({ fetchBoard }));
      expect(fetchBoard.mock.calls.length).toBeLessThanOrEqual(18);
      expect(fetchBoard.mock.calls.length).toBeGreaterThan(0);
    });

    it("resolves through a guessed teamtailor or personio board and registers it", async () => {
      for (const [ats, url] of [
        ["teamtailor", "https://velsera.teamtailor.com/jobs/123-vp-software-engineering"],
        ["personio", "https://velsera.jobs.personio.com/job/123"],
      ] as const) {
        const register = vi.fn(async () => undefined);
        const r = await resolveAggregatorRow(VEL, deps({
          register,
          fetchBoard: async (b) =>
            b.ats === ats && b.token === "velsera"
              ? { ok: true, employer: "Velsera", candidates: [job(b, "VP, Software Engineering- Clinical", url)] }
              : { ok: true, candidates: [] },
        }));
        expect(r.url).toBe(url);
        expect(r.outcome).toMatch(/by name guess/);
        expect(register).toHaveBeenCalledWith(expect.objectContaining({ ats, token: "velsera" }));
      }
    });

    it("rejects a guessed teamtailor or personio board whose employer name mismatches or is absent", async () => {
      for (const ats of ["teamtailor", "personio"] as const) {
        const register = vi.fn(async () => undefined);
        const mismatch = await resolveAggregatorRow(VEL, deps({
          register,
          fetchBoard: async (b) =>
            b.ats === ats
              ? { ok: true, employer: "Velsera Staffing", candidates: [job(b, "VP, Software Engineering- Clinical", "https://example.com/1")] }
              : { ok: true, candidates: [] },
        }));
        const absent = await resolveAggregatorRow(VEL, deps({
          register,
          fetchBoard: async (b) =>
            b.ats === ats
              ? { ok: true, candidates: [job(b, "VP, Software Engineering- Clinical", "https://example.com/1")] }
              : { ok: true, candidates: [] },
        }));
        expect(mismatch.url).toBeNull();
        expect(absent.url).toBeNull();
        expect(register).not.toHaveBeenCalled();
      }
    });

    it("never guesses ATSes whose board response carries no employer name", async () => {
      const seenAts = new Set<string>();
      await resolveAggregatorRow(VEL, deps({
        fetchBoard: async (b) => {
          seenAts.add(b.ats);
          return { ok: false };
        },
      }));
      expect(seenAts.has("lever")).toBe(false);
      expect(seenAts.has("ashby")).toBe(false);
      expect(seenAts.has("bamboohr")).toBe(false);
      expect(seenAts.has("teamtailor")).toBe(true);
      expect(seenAts.has("personio")).toBe(true);
    });

    it("extracts the company slug from Arbeitnow /jobs/companies/<slug>/ URLs", () => {
      expect(
        slugGuesses("Adesso", "https://www.arbeitnow.nl/jobs/companies/adesso-netherlands/senior-data-scientist-utrecht-196103"),
      ).toEqual(["adesso-netherlands", "adesso"]);
      expect(
        slugGuesses("Acme", "https://himalayas.app/companies/acme-hq/jobs/engineer?utm_source=api"),
      ).toEqual(["acme-hq", "acme"]);
      expect(slugGuesses("Acme", "https://jobicy.com/jobs/163127-applied-ai-engineer")).toEqual(["acme"]);
    });

    it("does not match when the company name normalises to empty", async () => {
      const register = vi.fn(async () => undefined);
      const r = await resolveAggregatorRow(
        { company: "Inc.", title: "Engineer", url: "https://himalayas.app/companies/empty-co/jobs/engineer" },
        deps({
          register,
          fetchBoard: async (b) => ({ ok: true, employer: "LLC", candidates: [job(b, "Engineer", "https://example.com/1")] }),
        }),
      );
      expect(r.url).toBeNull();
      expect(register).not.toHaveBeenCalled();
    });
  });
});
