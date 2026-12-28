import { describe, expect, it, vi } from "vitest";

const runDailyResearch = vi.hoisted(() => vi.fn(async () => 3));
vi.mock("../../../src/jobs/funded-research-run.js", async (original) => ({ ...(await original<object>()), runDailyResearch }));

import { realFundedDigestDeps } from "../../../src/jobs/funded-digest.js";

describe("the real digest dependencies", () => {
  it("research passes on how many briefs were made: the job writes both shared files again only when there are some", async () => {
    expect(await realFundedDigestDeps().research!(["id-1"])).toBe(3);
    expect(runDailyResearch).toHaveBeenCalledWith(["id-1"], expect.anything(), expect.any(Function));
  });
});
