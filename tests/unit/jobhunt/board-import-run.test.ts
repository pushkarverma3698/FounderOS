/** T-147: the weekly corpus import, plus the two board shapes the corpora now carry as full URLs. */
import { describe, expect, it, vi } from "vitest";

import { leverAdapter } from "../../../src/tools/jobhunt/adapters/lever.js";
import { teamtailorAdapter } from "../../../src/tools/jobhunt/adapters/teamtailor.js";
import { tokenForCorpusRow, type CandidateBoard } from "../../../src/tools/jobhunt/board-import.js";
import {
  AUTO_IMPORT_PLATFORMS,
  boardImportMessage,
  fetchCorpus,
  hiresInNetherlands,
  runBoardImport,
  verifyLive,
  type BoardImportDeps,
  type VerifiedBoard,
} from "../../../src/tools/jobhunt/board-import-run.js";
import { extractBoardToken } from "../../../src/tools/jobhunt/board-token.js";
import type { FreeAts, FreeBoard } from "../../../src/tools/jobhunt/free-boards.js";
import { atsApiFor } from "../../../src/tools/jobhunt/liveness-ats.js";

const board = (ats: FreeAts, token: string): FreeBoard => ({ name: "Acme", ats, token, markets: ["NL"] });
const row = (slug: string, name = "Acme") => ({ name, slug, url: slug });
const cand = (token: string, ats: FreeAts = "recruitee", name = token): CandidateBoard => ({ name, ats, token, matchedSponsor: `${name} B.V.` });
const verified = (b: CandidateBoard, nl: number, live = true): VerifiedBoard => ({ board: b, live, error: live ? null : "HTTP 404", postings: nl + 1, nlPostings: nl });

describe("corpus slugs written as full URLs", () => {
  it("reads a Lever EU board from the EU API", () => {
    const token = tokenForCorpusRow("lever", row("https://jobs.eu.lever.co/acme"));
    expect(token).toBe("eu/acme");
    expect(leverAdapter.getBoardUrl(board("lever", "eu/acme"))).toBe("https://api.eu.lever.co/v0/postings/acme?mode=json");
  });

  it("leaves an ordinary Lever board on the global API", () => {
    expect(tokenForCorpusRow("lever", row("acme"))).toBe("acme");
    expect(leverAdapter.getBoardUrl(board("lever", "acme"))).toBe("https://api.lever.co/v0/postings/acme?mode=json");
  });

  it("reads a Teamtailor board on the employer's own domain", () => {
    const token = tokenForCorpusRow("teamtailor", row("https://careers.acme.com"));
    expect(token).toBe("careers.acme.com");
    expect(teamtailorAdapter.getBoardUrl(board("teamtailor", "careers.acme.com"))).toBe("https://careers.acme.com/jobs.json");
    expect(teamtailorAdapter.getBoardUrl(board("teamtailor", "acme"))).toBe("https://acme.teamtailor.com/jobs.json");
  });

  it("drops a URL slug it has no reader for instead of registering a dead token", () => {
    expect(tokenForCorpusRow("ashby", row("https://careers.acme.com/jobs"))).toBeNull();
  });

  it("harvests and checks an EU Lever posting against the EU API", () => {
    expect(extractBoardToken("https://jobs.eu.lever.co/acme/1-2")).toEqual({ ats: "lever", token: "eu/acme" });
    expect(atsApiFor("https://jobs.eu.lever.co/acme/1-2")?.api).toBe("https://api.eu.lever.co/v0/postings/acme/1-2");
  });
});

describe("fetchCorpus", () => {
  it("refuses a truncated list", async () => {
    const fetchImpl = vi.fn(async () => new Response("name,slug,url\nAcme,acme,https://x\n"));
    await expect(fetchCorpus("ashby", fetchImpl as unknown as typeof fetch)).rejects.toThrow(/only 1 rows/);
  });
});

describe("verifyLive", () => {
  it("counts Dutch postings and reports a dead board with its error", async () => {
    const out = await verifyLive([cand("a"), cand("b")], "NL", async (b) =>
      b.token === "a"
        ? {
            ok: true,
            board: b,
            candidates: ["Amsterdam, Netherlands", "Berlin, Germany"].map((location, i) => ({
              board: b, externalId: String(i), title: "Engineer", url: "https://x", location, postedAt: null, description: null,
            })),
          }
        : { ok: false, board: b, error: "HTTP 404" },
    );
    expect(out.map((v) => [v.board.token, v.live, v.nlPostings, v.error])).toEqual([["a", true, 1, null], ["b", false, 0, "HTTP 404"]]);
    expect(out.map(hiresInNetherlands)).toEqual([true, false]);
  });
});

describe("runBoardImport", () => {
  const deps = (over: Partial<BoardImportDeps> = {}): BoardImportDeps => ({
    corpus: async (ats) => (ats === "recruitee" ? [row("acme"), row("known", "Known"), row("abroad", "Abroad")] : []),
    sponsors: () => ["Acme B.V.", "Known B.V.", "Abroad B.V."],
    employersCsv: () => "name,sector\nAcme,bank\n",
    existing: () => [board("recruitee", "known")],
    verify: async (cs) => cs.map((c) => verified(c, c.token === "acme" ? 3 : 0)),
    register: vi.fn(async () => undefined),
    send: vi.fn(async () => undefined),
    ...over,
  });

  it("registers only new boards with Dutch vacancies, once each", async () => {
    const d = deps();
    const out = await runBoardImport(d);
    expect(d.register).toHaveBeenCalledTimes(1);
    expect(d.register).toHaveBeenCalledWith({ name: "Acme", ats: "recruitee", token: "acme", markets: ["NL"] });
    expect(out).toEqual({ candidates: 2, added: 1, dead: 0, brokenLists: [] });
    expect(d.send).toHaveBeenCalledWith("Job supply: 1 new employer with 3 open jobs in the Netherlands added to the sweep.");
  });

  it("carries on when one list is down and names it", async () => {
    const d = deps({
      corpus: async (ats) => {
        if (ats === "ashby") throw new Error("HTTP 500");
        return ats === "recruitee" ? [row("acme")] : [];
      },
    });
    expect((await runBoardImport(d)).brokenLists).toEqual(["ashby"]);
    expect(d.register).toHaveBeenCalledTimes(1);
  });

  it("stays silent when nothing changed, and never asks Workday", async () => {
    const asked: FreeAts[] = [];
    const d = deps({ corpus: async (ats) => (asked.push(ats), []) });
    await runBoardImport(d);
    expect(d.send).not.toHaveBeenCalled();
    expect(asked).toEqual([...AUTO_IMPORT_PLATFORMS]);
    expect(asked).not.toContain("workday");
    expect(boardImportMessage({ candidates: 0, added: 0, dead: 0, brokenLists: [] }, 0)).toBeNull();
  });

  it("refuses an empty sponsor register", async () => {
    await expect(runBoardImport(deps({ sponsors: () => [] }))).rejects.toThrow(/zero names/);
  });
});
