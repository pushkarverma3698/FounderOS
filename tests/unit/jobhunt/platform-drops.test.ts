/** T-93: each free-ats-platform:<ats> ledger row carries its own stale/off_track/off_market/undated counts. */
import { describe, it, expect, vi } from "vitest";

const rows: Record<string, unknown>[] = [];
vi.mock("../../../src/db/job-run-queries.js", () => ({ recordIngestRun: async (r: Record<string, unknown>) => void rows.push(r) }));

const { buildPlatformHealth, recordPlatformHealth } = await import("../../../src/tools/jobhunt/platform-health.js");
const { dropCountsByPlatform } = await import("../../../src/tools/jobhunt/platform-drops.js");
const { getProfile } = await import("../../../src/tools/jobhunt/profile-config.js");

const NOW = new Date("2026-12-11T12:00:00Z");
const hoursAgo = (h: number) => new Date(NOW.getTime() - h * 3_600_000);
const mk = (ats: string, title: string, location: string, postedAt: Date | null) =>
  ({ board: { ats, token: "t", name: "n" }, title, location, postedAt, url: "https://x/" + title, externalId: title, description: null }) as never;

describe("per-platform drop counts", () => {
  const profile = getProfile();
  const candidates = [
    mk("greenhouse", "Senior Software Engineer", "Amsterdam, Netherlands", hoursAgo(2)),
    mk("greenhouse", "Senior Software Engineer", "Amsterdam, Netherlands", hoursAgo(5000)),
    mk("greenhouse", "Senior Software Engineer", "Amsterdam, Netherlands", null),
    mk("workable", "Senior Software Engineer", "Paris, France", hoursAgo(2)),
    mk("workable", "Senior Software Engineer", "Amsterdam, Netherlands", hoursAgo(5000)),
    mk("workable", "Barista", "Amsterdam, Netherlands", hoursAgo(2)),
  ];

  it("groups the filter counts by platform and sums to the combined filter", () => {
    const d = dropCountsByPlatform(candidates, NOW, undefined, profile);
    expect(d.get("greenhouse")).toMatchObject({ seen: 3, stale: 1, undated: 1, offTrack: 0, offMarket: 0 });
    expect(d.get("workable")).toMatchObject({ seen: 3, stale: 1, undated: 0, offTrack: 1, offMarket: 1 });
  });

  it("writes the counts onto the platform row; a platform with none keeps null columns", async () => {
    rows.length = 0;
    const health = buildPlatformHealth([{ ats: "workable" }, { ats: "ashby" }], [], [], []);
    await recordPlatformHealth("s", health, dropCountsByPlatform(candidates, NOW, undefined, profile));
    expect(rows.find((r) => r.feed === "free-ats-platform:workable")).toMatchObject({ seen: 3, stale: 1, undated: 0, off_track: 1, off_market: 1 });
    expect(rows.find((r) => r.feed === "free-ats-platform:ashby")?.stale).toBeUndefined();
  });
});
