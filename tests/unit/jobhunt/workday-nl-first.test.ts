/** T-149: 44 of 212 Dutch Workday boards were read a day. Ask Dutch first, keep partial reads, retry refused bodies. */
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const mockFetch = vi.fn();
vi.stubGlobal("fetch", mockFetch);

const { fetchBoard } = await import("../../../src/tools/jobhunt/free-ats-source.js");
const { hydrateDescriptions } = await import("../../../src/tools/jobhunt/free-ats-hydrate.js");
const { pendingBodies, resetPendingBodies } = await import("../../../src/tools/jobhunt/pending-bodies.js");
const { resetWorkdayRotation, requeueWorkdayBoards, selectWorkdayBoards, workdayGate } = await import(
  "../../../src/tools/jobhunt/workday-pacing.js"
);
import type { FreeBoard } from "../../../src/tools/jobhunt/free-boards.js";

const SLOT = 30 * 60_000;
const board = (i: number, market: "NL" | "DE" = "NL"): FreeBoard => ({ name: `T${i}`, ats: "workday", token: `${market}${i}/wd3/s`, markets: [market] });
const many = (n: number, market: "NL" | "DE" = "NL") => Array.from({ length: n }, (_, i) => board(i, market));
const refuse = () => ({ ok: false, status: 429, json: async () => ({}), headers: new Headers(), body: { cancel: async () => {} } });
const page = (paths: string[], total: number) => ({
  ok: true,
  status: 200,
  headers: new Headers(),
  json: async () => ({ total, jobPostings: paths.map((p) => ({ title: p, externalPath: `/job/${p}`, locationsText: "Amsterdam", postedOn: "Posted Today" })) }),
});
const searchOf = (init: { body?: string }) => (JSON.parse(init.body ?? "{}") as { searchText?: string }).searchText;

async function settle<T>(p: Promise<T>): Promise<T> {
  await vi.runAllTimersAsync();
  return p;
}

beforeEach(() => {
  vi.useFakeTimers();
  mockFetch.mockReset();
  resetWorkdayRotation();
  resetPendingBodies();
  workdayGate.reset();
});
afterEach(() => vi.useRealTimers());

describe("which boards a sweep asks", () => {
  it("gives Dutch boards 36 of 40 slots and still rotates the others", () => {
    const picked = selectWorkdayBoards([...many(100, "DE"), ...many(100)], 0);
    expect(picked.filter((b) => b.markets.includes("NL"))).toHaveLength(36);
    expect(picked).toHaveLength(40);
  });

  it("asks boards already read today only after every other board", () => {
    const boards = many(60);
    const fetched = new Set(boards.slice(0, 20).map((b) => b.token));
    const picked = selectWorkdayBoards(boards, 0, fetched);
    expect(picked).toHaveLength(40);
    expect(picked.filter((b) => fetched.has(b.token))).toEqual([]);
  });

  it("reaches every unread Dutch board before asking one twice", () => {
    const boards = many(108);
    const asked = [0, 1, 2].flatMap((s) => selectWorkdayBoards([...boards, ...many(50, "DE")], s * SLOT)).filter((b) => b.markets.includes("NL"));
    expect(new Set(asked.map((b) => b.token)).size).toBe(108);
  });

  it("puts a board that was picked but never asked first in line", () => {
    const boards = many(100);
    const [first] = selectWorkdayBoards(boards, 0);
    requeueWorkdayBoards([first!.token]);
    expect(selectWorkdayBoards(boards, SLOT).map((b) => b.token)).toContain(first!.token);
  });
});

describe("reading one board", () => {
  it("asks for the Dutch postings first and counts an overlapping posting once", async () => {
    mockFetch.mockImplementation(async (_url: string, init: { body?: string }) => (searchOf(init) === "Netherlands" ? page(["a", "b"], 2) : page(["b", "c"], 2)));
    const got = await settle(fetchBoard(board(1)));
    expect(searchOf(mockFetch.mock.calls[0]![1])).toBe("Netherlands");
    expect(got.ok && got.candidates.map((c) => c.title)).toEqual(["a", "b", "c"]);
  });

  it("pages through the Dutch postings, then reads one newest page, never more than five requests", async () => {
    mockFetch.mockImplementation(async (_url: string, init: { body?: string }) => page([`${searchOf(init)}${JSON.parse(init.body!).offset}`], searchOf(init) ? 35 : 2000));
    const got = await settle(fetchBoard(board(1)));
    expect(got.ok && got.candidates.map((c) => c.title)).toEqual(["Netherlands0", "Netherlands20", "0"]);
    mockFetch.mockClear();
    mockFetch.mockImplementation(async () => page(["x"], 4000));
    await settle(fetchBoard(board(1)));
    expect(mockFetch).toHaveBeenCalledTimes(5);
  });

  it("does not search for the Netherlands on a board outside it", async () => {
    mockFetch.mockImplementation(async () => page(["a"], 1));
    await settle(fetchBoard(board(1, "DE")));
    expect(mockFetch).toHaveBeenCalledTimes(1);
    expect(searchOf(mockFetch.mock.calls[0]![1])).toBe("");
  });

  it("keeps the pages it has when a later one is refused", async () => {
    mockFetch.mockImplementationOnce(async () => page(["a"], 1)).mockImplementation(async () => refuse());
    const got = await settle(fetchBoard(board(1)));
    expect(got.ok && got.candidates.map((c) => c.title)).toEqual(["a"]);
  });

  it("still fails when the first request is refused", async () => {
    mockFetch.mockImplementation(async () => refuse());
    expect(await settle(fetchBoard(board(1)))).toMatchObject({ ok: false, status: 429 });
    expect(mockFetch).toHaveBeenCalledTimes(1);
  });

  it("still fails when a later page breaks for another reason", async () => {
    mockFetch
      .mockImplementationOnce(async () => page(["a"], 1))
      .mockImplementation(async () => ({ ...refuse(), status: 404 }));
    expect(await settle(fetchBoard(board(1)))).toMatchObject({ ok: false, status: 404 });
  });
});

describe("a refused detail page", () => {
  const job = { board: board(1), externalId: "/job/a", title: "a", url: "https://x", location: "Amsterdam", postedAt: new Date(), description: null };

  it("is tried again next sweep and dropped from the list once it arrives", async () => {
    mockFetch.mockImplementationOnce(async () => refuse());
    await settle(hydrateDescriptions([job]));
    expect(pendingBodies([])).toEqual([job]);
    expect(pendingBodies([job])).toEqual([]); // this sweep found it itself

    workdayGate.reset();
    mockFetch.mockImplementation(async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ jobPostingInfo: { jobDescription: "Body" } }) }));
    const [done] = await settle(hydrateDescriptions([job]));
    expect(done!.description).toBe("Body");
    expect(pendingBodies([])).toEqual([]);
  });

  it("is still asked for when a page of its own board was refused this sweep", async () => {
    mockFetch.mockImplementationOnce(async () => page(["a"], 1)).mockImplementationOnce(async () => refuse());
    expect(await settle(fetchBoard(board(1)))).toMatchObject({ ok: true });

    mockFetch.mockImplementation(async () => ({ ok: true, status: 200, headers: new Headers(), json: async () => ({ jobPostingInfo: { jobDescription: "Body" } }) }));
    const [done] = await settle(hydrateDescriptions([job]));
    expect(done!.description).toBe("Body");
  });

  it("is given up after three days, and never kept for a missing posting", async () => {
    mockFetch.mockImplementationOnce(async () => refuse());
    await settle(hydrateDescriptions([job]));
    expect(pendingBodies([], Date.now() + 73 * 60 * 60_000)).toEqual([]);

    workdayGate.reset();
    mockFetch.mockImplementation(async () => ({ ...refuse(), status: 404 }));
    await settle(hydrateDescriptions([job]));
    expect(pendingBodies([])).toEqual([]);
  });
});
