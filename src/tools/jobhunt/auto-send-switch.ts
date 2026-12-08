/**
 * Auto-send: the per-profile runtime switch (`/autoapply on|off|status`)
 * =====================================================================
 * A tiny JSON file beside the apply profiles (`auto-send-<profile>.json` under the data root, which survives a
 * deploy). No settings table exists. A missing file is ON only for the founder's own profile (T-72 standing approval, his
 * own lane only); every other profile (Tashi's) stays off until someone runs `/autoapply on` for it. Off when the file is
 * unreadable or says anything but `on: true`: a switch that cannot be read is a switch that is off, and `/autoapply off`
 * writes the explicit off. The env switch (`AUTO_APPLY_SEND`) is separate; both
 * must be on to send.
 */

import { promises as fs } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { applyProfilePathFor } from "./apply-profile.js";
import { atomicWrite } from "./atomic-write.js";
import { DEFAULT_PROFILE_ID } from "./profile-config.js";

const fileSchema = z.object({ on: z.boolean(), changedAt: z.string() });

export function autoSendSwitchPath(profileId: string): string {
  return join(dirname(applyProfilePathFor(profileId)), `auto-send-${profileId}.json`);
}

/** `never_set` is a profile with no switch file at all (nobody has ever run `/autoapply on|off` for it); it acts as off. */
export type SwitchState = "on" | "off" | "never_set";

export async function readSwitchState(profileId: string): Promise<SwitchState> {
  try {
    const parsed = fileSchema.safeParse(JSON.parse(await fs.readFile(autoSendSwitchPath(profileId), "utf8")));
    return parsed.success && parsed.data.on ? "on" : "off";
  } catch (err) {
    // allow-failopen: this is a kill switch, so an unreadable file reads as OFF, the safe side.
    return (err as NodeJS.ErrnoException).code === "ENOENT" ? "never_set" : "off";
  }
}

export async function readRuntimeSwitch(profileId: string): Promise<boolean> {
  const state = await readSwitchState(profileId);
  // T-72: the founder's standing approval covers his own lane only, so a never-switched profile is on only for him.
  return state === "on" || (state === "never_set" && defaultsOn(profileId));
}

/** T-72: which profiles send with no switch file. Only the founder's own; another person's lane needs an explicit `/autoapply on`. */
export function defaultsOn(profileId: string): boolean {
  return profileId === DEFAULT_PROFILE_ID;
}

export async function writeRuntimeSwitch(profileId: string, on: boolean, now: Date = new Date()): Promise<void> {
  await atomicWrite(autoSendSwitchPath(profileId), `${JSON.stringify({ on, changedAt: now.toISOString() })}\n`);
}
