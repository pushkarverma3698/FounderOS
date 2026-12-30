/** T-155: the sweep tick sends the new jobs last, after the shadow pass gave them a lane and a CV, and even if that pass failed. */
import { beforeEach, expect, it, vi } from "vitest";

const calls = vi.hoisted(() => [] as string[]);
const shadow = vi.hoisted(() => ({ on: true, fail: false }));
vi.mock("../../../src/tools/jobhunt/sweep-runner.js", async (orig) => ({
  ...(await orig<typeof import("../../../src/tools/jobhunt/sweep-runner.js")>()),
  runFreeSweep: async () => void calls.push("sweep"),
}));
vi.mock("../../../src/tools/jobhunt/shadow-apply.js", () => ({
  shadowApplyEnabled: () => shadow.on,
  realShadowDeps: () => ({}),
  runShadowApply: async () => { calls.push("lanes"); if (shadow.fail) throw new Error("browser"); },
}));
vi.mock("../../../src/gateway/auto-send-hook.js", () => ({ realAutoSendHook: () => undefined }));
vi.mock("../../../src/jobs/ready-jobs-fresh.js", () => ({ runFreshJobsAfterSweep: async () => void calls.push("fresh") }));

import { runFreeSweepAndShadowApply } from "../../../src/jobs/scheduler.js";

beforeEach(() => { calls.length = 0; shadow.on = true; shadow.fail = false; });

it("runs after the lanes, also when that pass failed", async () => {
  await runFreeSweepAndShadowApply();
  shadow.fail = true;
  await runFreeSweepAndShadowApply();
  expect(calls).toEqual(["sweep", "lanes", "fresh", "sweep", "lanes", "fresh"]);
});

it("sends nothing when the shadow pass is off: no row has a lane then", async () => {
  shadow.on = false;
  await runFreeSweepAndShadowApply();
  expect(calls).toEqual(["sweep"]);
});
