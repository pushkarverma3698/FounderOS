/**
 * T-16: the funnel alert must agree with the digest. 2026-11-23..30: 20 alerts in 8 days ("0 passed for 6
 * sweeps", i.e. 3 h) while the same lanes posted new roles in the group digest.
 */
import { describe, it, expect } from "vitest";
import {
  afterQuietSweep,
  initialHeartbeat,
  type HeartbeatState,
} from "../../../src/tools/jobhunt/sweep-heartbeat.js";
import { newRoleRecently, retiredLineDue, NEW_ROLE_QUIET_WINDOW_MS } from "../../../src/tools/jobhunt/funnel-alert.js";
import { packFunnel, toState } from "../../../src/db/job-heartbeat-queries.js";
import type { FreeFunnel } from "../../../src/tools/jobhunt/free-ingest.js";
import type { JobLaneHeartbeat } from "../../../src/db/schema.js";

const HALF_HOUR = 30 * 60 * 1000;
const HOUR = 60 * 60 * 1000;
// A Wednesday, so the weekday threshold (6 sweeps) applies.
const START = new Date("2026-11-25T00:00:00Z");
const KNOWN_ONLY: FreeFunnel = {
  seen: 560, undated: 0, stale: 0, offTrack: 0, offMarket: 0, known: 560, bodyless: 0, screened: 0, boardFailures: 2,
};
const PROFILE = { candidateName: "Pushkar Verma" };

function run(sweeps: number, lastNewRoleAt: (now: Date) => Date | null, flagOn = true) {
  let state: HeartbeatState = initialHeartbeat(START);
  const pings: string[] = [];
  for (let i = 1; i <= sweeps; i++) {
    const now = new Date(START.getTime() + i * HALF_HOUR);
    const step = afterQuietSweep(state, 285, KNOWN_ONLY, now, null, PROFILE, flagOn ? { lastNewRoleAt: lastNewRoleAt(now) } : undefined);
    state = step.next;
    if (step.ping?.includes("funnel alert")) pings.push(step.ping);
  }
  return { state, pings };
}

describe("funnel alert vs new roles from any lane", () => {
  it("does NOT alert when a role was stored in the last day, even after 6 known-only sweeps", () => {
    const { pings } = run(8, (now) => new Date(now.getTime() - 4 * HOUR));
    expect(pings).toEqual([]);
  });

  it("still alerts, once, on a true streak: nothing stored for over a day", () => {
    const { pings } = run(60, (now) => new Date(now.getTime() - 25 * HOUR));
    expect(pings).toHaveLength(1);
    expect(pings[0]).toContain("0 candidates passed for 6 consecutive sweeps");
    expect(pings[0]).toContain("already known in tracker");
    expect(pings[0]).toContain("Action:");
  });

  it("alerts once the quiet window finally elapses, not never (the alert is held, not deleted)", () => {
    const lastRole = new Date(START.getTime() - HOUR);
    const { pings } = run(60, () => lastRole); // 30 h pass; window ends at 23 h into the run
    expect(pings).toHaveLength(1);
  });

  it("flag OFF: alerts at 6 sweeps even with a role 4 h old, in beta's wording", () => {
    const { pings } = run(8, (now) => new Date(now.getTime() - 4 * HOUR), false);
    expect(pings).toHaveLength(1);
    expect(pings[0]).toContain("either the market is flat or board fetches are serving stale data.");
    expect(pings[0]).not.toContain("Action:");
  });

  it("flag ON wording names the stage and an action; OFF does not", () => {
    const on = run(60, (now) => new Date(now.getTime() - 25 * HOUR), true).pings[0];
    const off = run(60, (now) => new Date(now.getTime() - 25 * HOUR), false).pings[0];
    expect(on).toContain("Action:");
    expect(off).not.toContain("Action:");
  });

  it("unknown last-role time keeps the old behaviour (alert at 6)", () => {
    const { pings } = run(8, () => null);
    expect(pings).toHaveLength(1);
  });

  it("newRoleRecently is false for null and for a role older than the window", () => {
    const now = new Date(START);
    expect(newRoleRecently(null, now)).toBe(false);
    expect(newRoleRecently(new Date(now.getTime() - NEW_ROLE_QUIET_WINDOW_MS - 1), now)).toBe(false);
    expect(newRoleRecently(new Date(now.getTime() - NEW_ROLE_QUIET_WINDOW_MS + 1), now)).toBe(true);
  });
});

describe("retired-boards line at most once a day", () => {
  it("is due when never sent, not due inside 24 h, due after", () => {
    expect(retiredLineDue(undefined, START)).toBe(true);
    expect(retiredLineDue(START.getTime() - 23 * HOUR, START)).toBe(false);
    expect(retiredLineDue(START.getTime() - 24 * HOUR, START)).toBe(true);
  });
});

describe("heartbeat persistence survives a restart", () => {
  it("round-trips the alert-sent flag, the retired-line time and the funnel", () => {
    const state: HeartbeatState = {
      ...initialHeartbeat(START),
      zeroPassStreak: 9,
      lastFunnel: KNOWN_ONLY,
      zeroPassAlerted: false,
      retiredLineAt: 1234,
    };
    const row = { ...packRow(state) } as unknown as JobLaneHeartbeat;
    const back = toState(row);
    expect(back.zeroPassAlerted).toBe(false);
    expect(back.retiredLineAt).toBe(1234);
    expect(back.lastFunnel).toEqual(KNOWN_ONLY);
  });

  it("a legacy row (no flags) loads with the flag unset and a null funnel stays null", () => {
    const back = toState({ ...packRow(initialHeartbeat(START)), last_funnel: null } as unknown as JobLaneHeartbeat);
    expect(back.zeroPassAlerted).toBeUndefined();
    expect(back.lastFunnel).toBeNull();
  });
});

function packRow(state: HeartbeatState) {
  return {
    quiet_sweeps: state.quietSweeps,
    boards_polled: state.boardsPolled,
    last_message_at: new Date(state.lastMessageAt),
    zero_pass_streak: state.zeroPassStreak,
    last_funnel: packFunnel(state),
  };
}
