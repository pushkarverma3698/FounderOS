import { describe, expect, it } from "vitest";
import { ageLabel, decideMacAlert, heartbeatLine, isWakingHoursIst, MAC_RESTART_COMMAND, offlineLine } from "../../../src/tools/jobhunt/mac-offline-alert.js";
import { runMacOfflineAlert, type MacAlertDeps } from "../../../src/jobs/mac-offline-alert.js";

// 2026-12-05 06:30 UTC = 12:00 IST (waking); 20:00 UTC = 01:30 IST next day (asleep)
const NOON_IST = new Date("2026-12-05T06:30:00Z");
const NIGHT_IST = new Date("2026-12-05T20:00:00Z");
const h = (d: Date, hours: number) => new Date(d.getTime() - hours * 3_600_000);

describe("isWakingHoursIst", () => {
  it("is 08:00 to 22:00 IST", () => {
    expect(isWakingHoursIst(new Date("2026-12-05T02:29:00Z"))).toBe(false); // 07:59
    expect(isWakingHoursIst(new Date("2026-12-05T02:30:00Z"))).toBe(true); // 08:00
    expect(isWakingHoursIst(new Date("2026-12-05T16:29:00Z"))).toBe(true); // 21:59
    expect(isWakingHoursIst(new Date("2026-12-05T16:30:00Z"))).toBe(false); // 22:00
    expect(isWakingHoursIst(NIGHT_IST)).toBe(false);
  });
});

describe("decideMacAlert", () => {
  it("alerts when silent over 2 h in waking hours", () => {
    expect(decideMacAlert({ lastBeat: h(NOON_IST, 2.5), alertedFor: null, now: NOON_IST })).toBe("offline");
  });
  it("stays quiet at 2 h or less, at night, or with no beat ever", () => {
    expect(decideMacAlert({ lastBeat: h(NOON_IST, 2), alertedFor: null, now: NOON_IST })).toBe("none");
    expect(decideMacAlert({ lastBeat: h(NIGHT_IST, 5), alertedFor: null, now: NIGHT_IST })).toBe("none");
    expect(decideMacAlert({ lastBeat: null, alertedFor: null, now: NOON_IST })).toBe("none");
  });
  it("does not repeat while the same outage is open", () => {
    const beat = h(NOON_IST, 30);
    expect(decideMacAlert({ lastBeat: beat, alertedFor: beat, now: NOON_IST })).toBe("none");
  });
  it("says back online once a newer beat arrives", () => {
    const old = h(NOON_IST, 30);
    const fresh = new Date(NOON_IST.getTime() - 60_000);
    expect(decideMacAlert({ lastBeat: fresh, alertedFor: old, now: NOON_IST })).toBe("online");
  });
});

function fake(lastBeat: Date | null, alerted: Date | null) {
  const state = { alerted, sent: [] as string[] };
  const deps: MacAlertDeps = {
    lastBeat: async () => lastBeat,
    alertedFor: async () => state.alerted,
    setAlertedFor: async (a) => { state.alerted = a; },
    send: async (t) => { state.sent.push(t); },
  };
  return { deps, state };
}

describe("runMacOfflineAlert", () => {
  it("alerts once per outage, surviving a restart (state read from storage), then announces return", async () => {
    const beat = h(NOON_IST, 240);
    const a = fake(beat, null);
    expect(await runMacOfflineAlert(a.deps, NOON_IST)).toBe("offline");
    expect(a.state.sent).toHaveLength(1);
    expect(a.state.sent[0]).toContain(MAC_RESTART_COMMAND);
    // a new process, same stored state
    const b = fake(beat, a.state.alerted);
    expect(await runMacOfflineAlert(b.deps, new Date(NOON_IST.getTime() + 1_800_000))).toBe("none");
    expect(b.state.sent).toHaveLength(0);
    // back
    const now2 = new Date(NOON_IST.getTime() + 3_600_000);
    const c = fake(new Date(now2.getTime() - 60_000), b.state.alerted);
    expect(await runMacOfflineAlert(c.deps, now2)).toBe("online");
    expect(c.state.sent).toEqual(["✅ Your Mac worker is back online."]);
    expect(c.state.alerted).toBeNull();
    // and a later outage alerts again
    const d = fake(h(now2, 3), c.state.alerted);
    expect(await runMacOfflineAlert(d.deps, now2)).toBe("offline");
  });
  it("keeps the alert open when the send fails, so the next tick retries", async () => {
    const a = fake(h(NOON_IST, 5), null);
    a.deps = { ...a.deps, send: async () => { throw new Error("telegram down"); } } as never;
    await expect(runMacOfflineAlert(a.deps, NOON_IST)).rejects.toThrow();
    expect(a.state.alerted).toBeNull();
  });
});

describe("wording", () => {
  it("labels ages and the heartbeat line", () => {
    expect(ageLabel(h(NOON_IST, 0.25), NOON_IST)).toBe("15 min");
    expect(ageLabel(h(NOON_IST, 3), NOON_IST)).toBe("3 h");
    expect(ageLabel(h(NOON_IST, 240), NOON_IST)).toBe("10 d");
    expect(heartbeatLine(h(NOON_IST, 240), NOON_IST)).toBe("Mac worker: last heartbeat 10 d ago");
    expect(heartbeatLine(null, NOON_IST)).toContain("no heartbeat");
    expect(offlineLine(h(NOON_IST, 240), NOON_IST)).toContain("10 d");
  });
});
