/**
 * Unit tests — `filterCandidates`, the free lane's three cheap pre-screen
 * filters (pure; `now` is passed in rather than read).
 *
 * THE FAILURE EACH FILTER GUARDS AGAINST: an undated posting read as fresh is
 * how a three-year-old listing reaches the top of a brief that promised new
 * roles; a remote posting with no stated country is the most reachable kind of
 * role on the board, so `unknown` must survive even though `other` does not.
 * Every drop must be counted — a silent drop and an empty market look identical
 * from outside.
 */

import { describe, it, expect, afterEach, vi } from "vitest";
import {
  filterCandidates,
  applyDeferredFreshness,
  summariseBodyless,
  FREE_LANE_MAX_AGE_HOURS,
} from "../../../src/tools/jobhunt/free-ingest.js";
import type { FreeCandidate } from "../../../src/tools/jobhunt/free-ats-source.js";
import type { FreeBoard } from "../../../src/tools/jobhunt/free-boards.js";

const BOARD: FreeBoard = { name: "Acme B.V.", ats: "greenhouse", token: "acme", markets: ["NL"] };

/** BambooHR is the only `dateOnlyInDetail` platform — see adapters/bamboohr.ts. */
const DEFERRED_BOARD: FreeBoard = {
  name: "Acme B.V.",
  ats: "bamboohr",
  token: "acme",
  markets: ["NL"],
};

function candidate(overrides: Partial<FreeCandidate> = {}): FreeCandidate {
  return {
    board: BOARD,
    externalId: "1",
    title: "Backend Engineer",
    url: "https://example.com/job/1",
    location: "Amsterdam, Netherlands",
    postedAt: new Date("2026-08-06T11:00:00Z"),
    description: null,
    ...overrides,
  };
}

const NOW = new Date("2026-08-06T12:00:00Z");

describe("filterCandidates — freshness", () => {
  it("keeps a posting inside the window and drops + counts one outside it", () => {
    const fresh = candidate({ postedAt: new Date("2026-08-06T10:00:00Z"), url: "u1" }); // 2h old
    const stale = candidate({ postedAt: new Date("2026-08-06T00:00:00Z"), url: "u2" }); // 12h old

    const { kept, notes } = filterCandidates([fresh, stale], NOW, 6);

    expect(kept).toEqual([fresh]);
    expect(notes.some((n) => n.includes("1 postings older than 6h"))).toBe(true);
  });

  it("keeps a posting exactly at the window edge", () => {
    const edge = candidate({ postedAt: new Date("2026-08-06T06:00:00Z") }); // exactly 6h old

    const { kept, notes } = filterCandidates([edge], NOW, 6);

    expect(kept).toEqual([edge]);
    expect(notes).toEqual([]);
  });

  it("drops a posting one minute past the window edge", () => {
    const pastEdge = candidate({ postedAt: new Date("2026-08-06T05:59:00Z") }); // 6h01m old

    const { kept, notes } = filterCandidates([pastEdge], NOW, 6);

    expect(kept).toEqual([]);
    expect(notes.some((n) => n.includes("older than 6h"))).toBe(true);
  });

  it("uses FREE_LANE_MAX_AGE_HOURS as the default window for a posting that names no country", () => {
    const withinDefault = candidate({
      postedAt: new Date(NOW.getTime() - (FREE_LANE_MAX_AGE_HOURS - 1) * 3_600_000),
      location: "Remote",
      url: "u1",
    });
    const beyondDefault = candidate({
      postedAt: new Date(NOW.getTime() - (FREE_LANE_MAX_AGE_HOURS + 1) * 3_600_000),
      location: "Remote",
      url: "u2",
    });

    const { kept } = filterCandidates([withinDefault, beyondDefault], NOW);

    expect(kept).toEqual([withinDefault]);
  });
});

describe("FREE_LANE_MAX_AGE_HOURS — env parsing", () => {
  /**
   * REGRESSION. The window was widened to 30 days because a 6h window dropped
   * 18,865 of 18,884 live postings and the lane screened zero. The first fix
   * read the override as `Number(process.env[...] ?? 720)`, which restores that
   * outcome from a single blank line in a .env: `??` only substitutes for
   * `undefined`, so `FREE_LANE_MAX_AGE_HOURS=` parses to `Number("")` === 0,
   * every posting is older than the window, and the lane goes dark with a green
   * test suite and no error anywhere.
   *
   * A misparse must therefore fail WIDE (fall back to 720), never NARROW. Zero
   * is not a legal window; it is the shape of a mistake.
   */
  const ORIGINAL = process.env["FREE_LANE_MAX_AGE_HOURS"];

  afterEach(() => {
    if (ORIGINAL === undefined) delete process.env["FREE_LANE_MAX_AGE_HOURS"];
    else process.env["FREE_LANE_MAX_AGE_HOURS"] = ORIGINAL;
    vi.resetModules();
  });

  async function windowFor(raw: string | undefined): Promise<number> {
    if (raw === undefined) delete process.env["FREE_LANE_MAX_AGE_HOURS"];
    else process.env["FREE_LANE_MAX_AGE_HOURS"] = raw;
    vi.resetModules();
    const mod = await import("../../../src/tools/jobhunt/free-ingest.js");
    return mod.FREE_LANE_MAX_AGE_HOURS;
  }

  it.each([
    ["unset", undefined],
    ["blank", ""],
    ["whitespace", "   "],
    ["zero", "0"],
    ["negative", "-6"],
    ["non-numeric", "30d"],
  ])("falls back to 720h when the override is %s", async (_label, raw) => {
    await expect(windowFor(raw)).resolves.toBe(720);
  });

  it("honours a deliberate numeric override", async () => {
    await expect(windowFor("48")).resolves.toBe(48);
  });

  it("never yields a window that would drop every posting", async () => {
    for (const raw of [undefined, "", "   ", "0", "-6", "30d", "48"]) {
      expect(await windowFor(raw)).toBeGreaterThan(0);
    }
  });
});

describe("filterCandidates — undated postings", () => {
  it("drops a posting with no publication date and counts it separately from stale ones", () => {
    // Treating unknown age as fresh is the specific failure this guards against.
    const undated = candidate({ postedAt: null, url: "u1" });
    const stale = candidate({ postedAt: new Date("2026-08-01T00:00:00Z"), url: "u2" });

    const { kept, notes } = filterCandidates([undated, stale], NOW, 6);

    expect(kept).toEqual([]);
    const undatedNote = notes.find((n) => n.includes("stated no publication date"));
    const staleNote = notes.find((n) => n.includes("older than 6h"));
    expect(undatedNote).toContain("1 postings");
    expect(staleNote).toContain("1 postings");
    expect(undatedNote).not.toBe(staleNote);
  });
});

describe("filterCandidates — a platform whose date only exists on the detail payload", () => {
  /**
   * THE DEFECT THIS PREVENTS (2026-08-24). BambooHR's `/careers/list` carries no
   * date field at all — the date lives only on `/careers/{id}/detail`. Because
   * this filter runs BEFORE hydration, judging freshness here would count every
   * BambooHR posting as `undated` and drop it, so 85 sponsor boards would be
   * polled forever and yield nothing — and silently, because "no fresh roles"
   * and "we discarded them all" print identically.
   *
   * Track and market are still judged here, where title and location ARE
   * present, so the deferral costs no extra detail fetches on the ~87% that were
   * going to be dropped anyway.
   */
  it("KEEPS an undated posting from a dateOnlyInDetail board instead of dropping it", () => {
    const undatedBamboo = candidate({ board: DEFERRED_BOARD, postedAt: null });

    const { kept, notes } = filterCandidates([undatedBamboo], NOW, 6);

    expect(kept).toEqual([undatedBamboo]);
    expect(notes).toEqual([]);
  });

  it("still drops it for track — deferral applies to the DATE only", () => {
    const offTrack = candidate({
      board: DEFERRED_BOARD,
      postedAt: null,
      title: "Warehouse Associate",
    });

    const { kept, notes } = filterCandidates([offTrack], NOW, 6);

    expect(kept).toEqual([]);
    expect(notes.some((n) => n.includes("matched none of Pushkar Verma's tracks"))).toBe(true);
  });

  it("still drops it for market — deferral applies to the DATE only", () => {
    const offMarket = candidate({
      board: DEFERRED_BOARD,
      postedAt: null,
      location: "Berlin, Germany",
    });

    expect(filterCandidates([offMarket], NOW, 6).kept).toEqual([]);
  });

  it("does NOT defer for an ordinary platform — greenhouse undated is still dropped here", () => {
    const undatedGreenhouse = candidate({ board: BOARD, postedAt: null });

    expect(filterCandidates([undatedGreenhouse], NOW, 6).kept).toEqual([]);
  });
});

describe("applyDeferredFreshness — the second half of that deferral", () => {
  it("drops a deferred posting that hydration revealed to be stale", () => {
    const stale = candidate({
      board: DEFERRED_BOARD,
      postedAt: new Date("2026-08-06T00:00:00Z"), // 12h old against a 6h window
    });

    const { kept, stale: staleCount } = applyDeferredFreshness([stale], NOW, 6);

    expect(kept).toEqual([]);
    expect(staleCount).toBe(1);
  });

  it("keeps a deferred posting that hydration revealed to be fresh", () => {
    const fresh = candidate({
      board: DEFERRED_BOARD,
      postedAt: new Date("2026-08-06T10:00:00Z"), // 2h old
    });

    const { kept, stale, undated } = applyDeferredFreshness([fresh], NOW, 6);

    expect(kept).toEqual([fresh]);
    expect(stale).toBe(0);
    expect(undated).toBe(0);
  });

  it("drops a deferred posting still undated after hydration — never assumes fresh", () => {
    const stillUndated = candidate({ board: DEFERRED_BOARD, postedAt: null });

    const { kept, undated } = applyDeferredFreshness([stillUndated], NOW, 6);

    expect(kept).toEqual([]);
    expect(undated).toBe(1);
  });

  it("passes an ordinary platform's postings through untouched, whatever their date", () => {
    // Their freshness was already settled by filterCandidates; re-judging here
    // would double-count them in the funnel.
    const ordinaryStale = candidate({ board: BOARD, postedAt: new Date("2020-01-01T00:00:00Z") });
    const ordinaryUndated = candidate({ board: BOARD, postedAt: null, url: "u2" });

    const { kept, stale, undated } = applyDeferredFreshness([ordinaryStale, ordinaryUndated], NOW, 6);

    expect(kept).toEqual([ordinaryStale, ordinaryUndated]);
    expect(stale).toBe(0);
    expect(undated).toBe(0);
  });
});

describe("filterCandidates — track", () => {
  it("drops a title classifyTrack cannot classify, and counts it", () => {
    const unclassifiable = candidate({ title: "Warehouse Associate" });

    const { kept, notes } = filterCandidates([unclassifiable], NOW, 6);

    expect(kept).toEqual([]);
    expect(notes.some((n) => n.includes("1 postings matched none of Pushkar Verma's tracks"))).toBe(true);
  });
});

describe("filterCandidates — market", () => {
  it("drops a posting whose location resolves to `other`", () => {
    const other = candidate({ location: "Berlin, Germany" });

    const { kept, notes } = filterCandidates([other], NOW, 6);

    expect(kept).toEqual([]);
    expect(notes.some((n) => n.includes("1 postings were outside Netherlands or India"))).toBe(
      true,
    );
  });

  it("KEEPS a posting whose location resolves to `unknown` — remote roles often state no country", () => {
    const unknownLocation = candidate({ location: "Remote" });

    const { kept, notes } = filterCandidates([unknownLocation], NOW, 6);

    expect(kept).toEqual([unknownLocation]);
    expect(notes).toEqual([]);
  });
});

describe("filterCandidates — note discipline", () => {
  it("emits no notes at all when nothing was dropped", () => {
    const clean = candidate();

    const { kept, notes } = filterCandidates([clean], NOW, 6);

    expect(kept).toEqual([clean]);
    expect(notes).toEqual([]);
  });

  it("emits a note only for the filters that actually dropped something, in a mixed batch", () => {
    const passes = candidate({ url: "u1" });
    const offTrack = candidate({ title: "Warehouse Associate", url: "u2" });

    const { notes } = filterCandidates([passes, offTrack], NOW, 6);

    expect(notes).toHaveLength(1);
    expect(notes[0]).toContain("matched none of Pushkar Verma's tracks");
  });

  it("every note names a non-zero count", () => {
    const undated = candidate({ postedAt: null, url: "u1" });
    const stale = candidate({ postedAt: new Date("2026-08-01T00:00:00Z"), url: "u2" });
    const offTrack = candidate({ title: "Warehouse Associate", url: "u3" });
    const offMarket = candidate({ location: "Berlin, Germany", url: "u4" });

    const { notes } = filterCandidates([undated, stale, offTrack, offMarket], NOW, 6);

    expect(notes).toHaveLength(4);
    for (const note of notes) {
      expect(note).not.toMatch(/\b0 postings/);
      expect(note).toMatch(/^\d+ postings/);
    }
  });
});

describe("filterCandidates — a 10h+ unseen posting survives on age alone", () => {
  /**
   * THE FOUNDER-REQUESTED REGRESSION (2026-08-10).
   *
   * The 6h window was not merely too tight, it was disjoint from the data: across
   * 285 live registry boards, 18,846 candidates, the YOUNGEST posting was 10.3
   * hours old and the median was 62 days. Prod recorded 64 sweeps, 1,306,522
   * postings requested, 0 screened. These cases pin the exact ages that used to
   * return nothing, so a future narrowing of the window fails here first rather
   * than in a silent sweep.
   *
   * Deduplication is `keepUnseen`'s job, not the window's — these candidates are
   * UNSEEN, and age must not be what removes them.
   */
  const AGES_THAT_RETURNED_ZERO = [10.3, 12, 24, 48, 72, 218, 719];

  it.each(AGES_THAT_RETURNED_ZERO)("keeps an unseen posting %sh old", (hours) => {
    const posting = candidate({ postedAt: new Date(NOW.getTime() - hours * 3_600_000) });

    const { kept } = filterCandidates([posting], NOW);

    expect(kept).toEqual([posting]);
  });

  it("keeps the exact 10.3h posting that was the youngest on the whole registry", () => {
    const youngest = candidate({ postedAt: new Date(NOW.getTime() - 10.3 * 3_600_000) });

    const { kept, notes } = filterCandidates([youngest], NOW);

    expect(kept).toEqual([youngest]);
    expect(notes.join(" ")).not.toMatch(/older than/);
  });

  it("drops a 10h posting for TRACK, never for age — the reason must name the real cause", () => {
    const offTrack = candidate({
      title: "Warehouse Associate",
      postedAt: new Date(NOW.getTime() - 10 * 3_600_000),
    });

    const { kept, notes } = filterCandidates([offTrack], NOW);

    expect(kept).toEqual([]);
    expect(notes.some((n) => n.includes("matched none of Pushkar Verma's tracks"))).toBe(true);
    expect(notes.join(" ")).not.toMatch(/older than/);
  });

  it("the default window admits everything the boards actually publish", () => {
    // p90 across the live registry was 8,281h; the default must at minimum admit
    // the median (1,478h) so a normal board is not 50% invisible.
    expect(FREE_LANE_MAX_AGE_HOURS).toBeGreaterThan(720 - 1);
  });
});

/**
 * The last gate, and until 2026-09-06 the only one that dropped postings under a
 * single count with no cause attached. It ate 100% of the free lane's survivors
 * for thirty hours — six Lever postings and one Personio one — and reported them
 * as the bare number 7. "7 postings had no readable description" reads like an
 * employer's fault; `lever inlined-empty ×6` reads like ours, which it was.
 */
describe("summariseBodyless — a drop that names its own cause", () => {
  it("splits the count by platform and cause instead of reporting a bare number", () => {
    const note = summariseBodyless([
      candidate({ board: { ...BOARD, ats: "lever" }, url: "u1" }),
      candidate({ board: { ...BOARD, ats: "lever" }, url: "u2" }),
      candidate({ board: { ...BOARD, ats: "greenhouse" }, url: "u3" }),
    ]);

    expect(note).toContain("3 postings had no readable description");
    expect(note).toContain("lever inlined-empty ×2");
    expect(note).toContain("greenhouse detail-empty ×1");
  });

  it("names an unregistered platform as ours to fix, not as an empty posting", () => {
    // Cast because `FreeAts` is a closed union and the registry parser rejects
    // anything outside it — so today this can only happen by adding a platform
    // to the union without writing its adapter. That is precisely the mistake
    // worth catching by name rather than as "the employer posted nothing".
    const unregistered = "jobvite" as FreeBoard["ats"];
    const note = summariseBodyless([candidate({ board: { ...BOARD, ats: unregistered }, url: "u1" })]);

    expect(note).toContain("jobvite no-adapter ×1");
  });

  it("returns null when nothing was dropped, so the caller adds no note", () => {
    expect(summariseBodyless([])).toBeNull();
  });
});

describe("filterCandidates — T-148 stale on-track NL age bands", () => {
  const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);

  it("counts stale NL on-track postings by age band and ignores off-track, off-market and fresh ones", () => {
    const rows = [
      candidate({ url: "a", postedAt: daysAgo(45) }),
      candidate({ url: "b", postedAt: daysAgo(46) }),
      candidate({ url: "c", postedAt: daysAgo(75) }),
      candidate({ url: "d", postedAt: daysAgo(200) }),
      candidate({ url: "e", postedAt: daysAgo(45), title: "Barista" }),
      candidate({ url: "f", postedAt: daysAgo(45), location: "Paris, France" }),
      candidate({ url: "g", postedAt: daysAgo(5) }),
    ];

    const { counts } = filterCandidates(rows, NOW, 720);

    expect(counts.stale).toBe(6);
    expect(counts.staleOnTrackInMarket).toEqual({ under30: 0, d30to60: 2, d60to90: 1, d90plus: 1 });
  });

  it("bands a deferred (dateOnlyInDetail) stale row and files a short window under under30", () => {
    const deferred = candidate({ board: DEFERRED_BOARD, url: "x", postedAt: daysAgo(45) });
    expect(applyDeferredFreshness([deferred], NOW, 720).staleOnTrackInMarket).toEqual({
      under30: 0, d30to60: 1, d60to90: 0, d90plus: 0,
    });
    const tenDays = candidate({ url: "y", postedAt: daysAgo(10) });
    expect(filterCandidates([tenDays], NOW, 168).counts.staleOnTrackInMarket.under30).toBe(1);
  });
});

describe("the default age window — T-150, Dutch postings stay candidates for 90 days", () => {
  const daysAgo = (d: number) => new Date(NOW.getTime() - d * 86_400_000);
  const NL = "Amsterdam, Netherlands";
  const keptUrls = (rows: Parameters<typeof filterCandidates>[0], maxAgeHours?: number) =>
    filterCandidates(rows, NOW, maxAgeHours).kept.map((c) => c.url);

  it("keeps a Dutch posting up to 90 days and drops it after", () => {
    const rows = [
      candidate({ url: "31", location: NL, postedAt: daysAgo(31) }),
      candidate({ url: "90", location: NL, postedAt: daysAgo(90) }),
      candidate({ url: "91", location: NL, postedAt: daysAgo(91) }),
    ];
    expect(keptUrls(rows)).toEqual(["31", "90"]);
  });

  it("holds a posting that names no country, or another one, to 30 days", () => {
    const rows = [
      candidate({ url: "remote-29", location: "Remote", postedAt: daysAgo(29) }),
      candidate({ url: "remote-31", location: "Remote", postedAt: daysAgo(31) }),
      candidate({ url: "paris-31", location: "Paris, France", postedAt: daysAgo(31) }),
    ];
    const { kept, counts } = filterCandidates(rows, NOW);
    expect(kept.map((c) => c.url)).toEqual(["remote-29"]);
    expect(counts.stale).toBe(2);
  });

  it("lets an explicit window win, Dutch or not", () => {
    expect(keptUrls([candidate({ url: "a", location: NL, postedAt: daysAgo(31) })], 720)).toEqual([]);
    expect(keptUrls([candidate({ url: "b", location: NL, postedAt: daysAgo(200) })], 24 * 365)).toEqual(["b"]);
  });

  it("applies the same rule to a platform dated only by its detail page", () => {
    const row = (url: string, location: string, days: number) =>
      candidate({ board: DEFERRED_BOARD, url, location, postedAt: daysAgo(days) });
    const { kept, stale } = applyDeferredFreshness(
      [row("nl-60", NL, 60), row("nl-91", NL, 91), row("remote-60", "Remote", 60)],
      NOW,
    );
    expect(kept.map((c) => c.url)).toEqual(["nl-60"]);
    expect(stale).toBe(2);
  });
});
