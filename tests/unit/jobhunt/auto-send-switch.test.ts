import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { autoSendSwitchPath, readRuntimeSwitch, readSwitchState, writeRuntimeSwitch } from "../../../src/tools/jobhunt/auto-send-switch.js";

let dir = "";
let saved: string | undefined;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "autosend-"));
  saved = process.env["APPLY_PROFILE_PATH"];
  process.env["APPLY_PROFILE_PATH"] = join(dir, "apply-profile.json");
});
afterEach(() => {
  if (saved === undefined) delete process.env["APPLY_PROFILE_PATH"];
  else process.env["APPLY_PROFILE_PATH"] = saved;
  rmSync(dir, { recursive: true, force: true });
});

describe("runtime switch", () => {
  it("is on when the file is missing (T-72 standing approval)", async () => {
    expect(await readRuntimeSwitch("default")).toBe(true);
  });
  it("round-trips on and off per profile", async () => {
    await writeRuntimeSwitch("p1", true);
    expect(await readRuntimeSwitch("p1")).toBe(true);
    expect(await readRuntimeSwitch("p2")).toBe(true);
    await writeRuntimeSwitch("p1", false);
    expect(await readRuntimeSwitch("p1")).toBe(false);
  });
  it("an explicit off stays off", async () => {
    await writeRuntimeSwitch("p1", false);
    expect(await readRuntimeSwitch("p1")).toBe(false);
  });
  it("reads a corrupt or wrong-shaped file as off", async () => {
    writeFileSync(autoSendSwitchPath("p1"), "{not json");
    expect(await readRuntimeSwitch("p1")).toBe(false);
    writeFileSync(autoSendSwitchPath("p1"), JSON.stringify({ on: "yes" }));
    expect(await readRuntimeSwitch("p1")).toBe(false);
  });
});

describe("readSwitchState", () => {
  it("tells a never-set profile from an explicit off", async () => {
    expect(await readSwitchState("wife-nl-finance")).toBe("never_set");
    await writeRuntimeSwitch("p1", false);
    expect(await readSwitchState("p1")).toBe("off");
    await writeRuntimeSwitch("p1", true);
    expect(await readSwitchState("p1")).toBe("on");
  });
  it("reads a corrupt file as off, not never set", async () => {
    writeFileSync(autoSendSwitchPath("p1"), "{not json");
    expect(await readSwitchState("p1")).toBe("off");
  });
});
