/** T-103: a worldwide country list that happens to include the Netherlands is not a Dutch posting. */
import { describe, it, expect } from "vitest";
import { countryFromLocation } from "../../../src/tools/jobhunt/country.js";
import { filterCandidates } from "../../../src/tools/jobhunt/free-ingest-filters.js";
import { WIFE_FINANCE_PROFILE } from "../../../src/tools/jobhunt/profiles/wife-nl-finance.js";
import type { FreeCandidate } from "../../../src/tools/jobhunt/free-ats-source.js";

const WORLDWIDE =
  "Afghanistan, Albania, Algeria, Angola, Argentina, Armenia, Australia, Austria, Belgium, Netherlands, Norway, Peru";

describe("worldwide multi-country location", () => {
  it("does not resolve to NL", () => {
    expect(countryFromLocation(WORLDWIDE, WIFE_FINANCE_PROFILE)).not.toBe("NL");
  });
  it("still resolves a normal two-part location", () => {
    expect(countryFromLocation("Amsterdam, Netherlands", WIFE_FINANCE_PROFILE)).toBe("NL");
    expect(countryFromLocation("Amsterdam", WIFE_FINANCE_PROFILE)).toBe("NL");
  });
  it("a long list of one country's offices keeps that country (T-107)", () => {
    const nl = "Amsterdam, Utrecht, Rotterdam, The Hague, Eindhoven, Netherlands";
    expect(countryFromLocation(nl, WIFE_FINANCE_PROFILE)).toBe("NL");
    expect(countryFromLocation("Mumbai, Pune, Bengaluru, Hyderabad, Chennai, India", WIFE_FINANCE_PROFILE)).toBe("IN");
  });
  it("a short list of two countries is unchanged", () => {
    expect(countryFromLocation("Netherlands, Belgium", WIFE_FINANCE_PROFILE)).toBe("NL");
  });
});

describe("filterCandidates keeps the Amsterdam row for wife-nl-finance", () => {
  it("passes an Amsterdam FP&A row", () => {
    const c = {
      title: "FP&A Analyst",
      location: "Amsterdam",
      postedAt: new Date("2026-12-13T00:00:00Z"),
      board: { ats: "greenhouse" },
    } as unknown as FreeCandidate;
    const out = filterCandidates([c], new Date("2026-12-14T00:00:00Z"), 720, WIFE_FINANCE_PROFILE);
    expect(out.counts.offMarket).toBe(0);
    expect(out.kept).toHaveLength(1);
  });
});
