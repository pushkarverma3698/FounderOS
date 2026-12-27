/** T-99: every posting handed to filterCandidates lands in exactly ONE bucket, per profile and per sweep. */
import { describe, it, expect } from "vitest";
import { filterCandidates } from "../../../src/tools/jobhunt/free-ingest-filters.js";
import { dropCountsByPlatform } from "../../../src/tools/jobhunt/platform-drops.js";
import { listProfiles } from "../../../src/tools/jobhunt/profile-config.js";

const NOW = new Date("2026-12-13T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
const mk = (ats: string, title: string, location: string, postedAt: Date | null) =>
  ({ board: { ats, token: "t", name: "n" }, title, location, postedAt, url: "https://x/" + title, externalId: title, description: null }) as never;

// A posting failing two gates at once (stale AND off-track AND off-market) must still count once.
const postings = [
  mk("personio", "Senior Software Engineer", "Amsterdam, Netherlands", hoursAgo(2)),
  mk("personio", "Barista", "Paris, France", hoursAgo(5000)),
  mk("teamtailor", "Barista", "Amsterdam, Netherlands", null),
];

describe("filter counts partition the postings", () => {
  it("has two profiles to run over", () => expect(listProfiles().length).toBeGreaterThanOrEqual(2));

  for (const profile of listProfiles()) {
    it(`stale+offTrack+offMarket+undated+kept == given (${profile.id})`, () => {
      const { kept, counts } = filterCandidates(postings, NOW, 720, profile);
      expect(counts.stale + counts.offTrack + counts.offMarket + counts.undated + kept.length).toBe(postings.length);
    });

    it(`per-platform rows never drop more than they saw (${profile.id})`, () => {
      for (const d of dropCountsByPlatform(postings, NOW, 720, profile).values()) {
        expect(d.stale + d.offTrack + d.offMarket + d.undated).toBeLessThanOrEqual(d.seen);
      }
    });
  }
});
