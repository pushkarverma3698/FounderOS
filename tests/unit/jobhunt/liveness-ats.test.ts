/** T-61: per-platform liveness through the public posting JSON; network mocked. */
import { afterEach, describe, expect, it, vi } from "vitest";

vi.mock("../../../src/infra/logger.js", () => ({
  logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

const { atsApiFor, checkAtsPosting } = await import("../../../src/tools/jobhunt/liveness-ats.js");
const { verifyLiveness } = await import("../../../src/tools/jobhunt/liveness.js");

const UUID = "11111111-2222-3333-4444-555555555555";
const json = (status: number, body: unknown = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

afterEach(() => vi.restoreAllMocks());

describe("atsApiFor", () => {
  it("maps the four platforms to their public posting API", () => {
    expect(atsApiFor("https://job-boards.greenhouse.io/acme/jobs/123")?.api).toBe("https://boards-api.greenhouse.io/v1/boards/acme/jobs/123");
    expect(atsApiFor("https://job-boards.eu.greenhouse.io/acme/jobs/123")?.api).toBe("https://boards-api.greenhouse.io/v1/boards/acme/jobs/123");
    expect(atsApiFor(`https://jobs.lever.co/acme/${UUID}`)?.api).toBe(`https://api.lever.co/v0/postings/acme/${UUID}`);
    expect(atsApiFor(`https://jobs.ashbyhq.com/acme/${UUID}`)?.api).toBe("https://api.ashbyhq.com/posting-api/job-board/acme");
    expect(atsApiFor("https://jobs.smartrecruiters.com/Acme/744000-some-title")?.api).toBe("https://api.smartrecruiters.com/v1/companies/Acme/postings/744000");
  });
  it("returns null for other hosts", () => {
    expect(atsApiFor("https://himalayas.app/jobs/x")).toBeNull();
    expect(atsApiFor("not a url")).toBeNull();
  });
});

describe("checkAtsPosting", () => {
  it.each([
    ["https://job-boards.greenhouse.io/acme/jobs/123"],
    [`https://jobs.lever.co/acme/${UUID}`],
    ["https://jobs.smartrecruiters.com/Acme/744000-t"],
  ])("200 is live, 404 is expired: %s", async (url) => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(json(200));
    expect((await checkAtsPosting(url))?.liveness).toBe("live");
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(json(404));
    expect((await checkAtsPosting(url))?.liveness).toBe("expired");
  });

  it("Ashby: live when the board lists the id, expired when it does not", async () => {
    const url = `https://jobs.ashbyhq.com/acme/${UUID}`;
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(json(200, { jobs: [{ id: UUID }] }));
    expect((await checkAtsPosting(url))?.liveness).toBe("live");
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(json(200, { jobs: [{ id: "other" }] }));
    expect((await checkAtsPosting(url))?.liveness).toBe("expired");
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(json(404));
    expect((await checkAtsPosting(url))?.liveness).toBe("unverifiable");
  });

  it("Ashby: an empty board list is unverifiable, never expired (T-68)", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(json(200, { jobs: [] }));
    expect((await checkAtsPosting(`https://jobs.ashbyhq.com/acme/${UUID}`))?.liveness).toBe("unverifiable");
  });

  it("a network error is unknown after one retry, never expired", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("ECONNRESET"));
    const r = await checkAtsPosting("https://job-boards.greenhouse.io/acme/jobs/123", { retryDelayMs: 0 });
    expect(r?.liveness).toBe("unverifiable");
    expect(spy).toHaveBeenCalledTimes(2);
  });

  it("a 5xx then a 200 recovers to live", async () => {
    vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(json(503)).mockResolvedValueOnce(json(200));
    const r = await checkAtsPosting("https://job-boards.greenhouse.io/acme/jobs/123", { retryDelayMs: 0 });
    expect(r?.liveness).toBe("live");
  });

  it("verifyLiveness uses the API path for an ATS url", async () => {
    const spy = vi.spyOn(globalThis, "fetch").mockResolvedValue(json(404));
    const [res] = await verifyLiveness([{ id: "a", url: `https://jobs.lever.co/acme/${UUID}`, source: "free-ats-ingest" }]);
    expect(res?.liveness).toBe("expired");
    expect(String(spy.mock.calls[0]?.[0])).toContain("api.lever.co");
  });
});
