/**
 * T-38: a Mac-lane row while the Mac is offline moves to the Telegram apply queue (the "site" group, where he
 * approves and finishes each role himself). Rows already waiting move too, because the group is read, not stored.
 */
import { describe, expect, it } from "vitest";
import { buildQueueDigest } from "../../../src/jobs/apply-queue-digest.js";
import { countQueue, queueGroupOf } from "../../../src/tools/jobhunt/apply-queue.js";

const macRow = { apply_lane: "hand_off", apply_lane_reason: "Bot check on the form (datadome); a person has to solve it" };
const siteRow = { apply_lane: "hand_off", apply_lane_reason: "Workday: needs a login" };

describe("Mac lane while the Mac is offline", () => {
  it("keeps a Mac row in the Mac group while the Mac is online", () => {
    expect(queueGroupOf(macRow, true)).toBe("mac");
    expect(queueGroupOf(macRow)).toBe("mac");
  });

  it("re-routes a Mac row to the Telegram queue when the Mac is offline", () => {
    expect(queueGroupOf(macRow, false)).toBe("site");
    expect(queueGroupOf(siteRow, false)).toBe("site");
  });

  it("moves rows that were already waiting: counts show none on the Mac", () => {
    const c = countQueue([macRow, macRow, siteRow], false);
    expect(c).toEqual({ ready: 0, answer: 0, mac: 0, site: 3 });
  });

  it("the nightly digest stops saying 'need a click on your Mac (Mac offline)'", () => {
    const link = { url: "https://x.test/q", inTelegram: true, macOnline: false };
    const text = buildQueueDigest("P", [macRow, macRow], link)!.text;
    expect(text).not.toContain("Mac");
    expect(text).toContain("2 need you on the site");
  });
});
