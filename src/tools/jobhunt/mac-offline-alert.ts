/**
 * Mac worker offline alert (T-60): the pure rules
 * ================================================
 * One Telegram line when the Mac has been silent over 2 h in the founder's waking hours (IST), once per outage,
 * with the command that restarts it; one line when it is back. `alertedFor` is the `last_beat_at` the alert was sent
 * for (null = no open alert); the caller persists it in agents.mac_worker_beat so a process restart cannot repeat it.
 */

import { macOnline } from "./mac-worker-rules.js";

export const MAC_SILENT_MS = 2 * 60 * 60 * 1000;
export const WAKING_ZONE = "Asia/Kolkata";
/** Waking hours in IST: 08:00 up to, not including, 22:00. */
export const WAKING_START_HOUR = 8;
export const WAKING_END_HOUR = 22;

/** The command for the Mac's Terminal: the launchd job (scripts/mac-worker/com.founderos.mac-worker.plist.template) has KeepAlive. */
export const MAC_RESTART_COMMAND = "launchctl kickstart -k gui/$(id -u)/com.founderos.mac-worker";

export function isWakingHoursIst(now: Date): boolean {
  const h = Number(new Intl.DateTimeFormat("en-GB", { timeZone: WAKING_ZONE, hour: "2-digit", hourCycle: "h23" }).format(now));
  return h >= WAKING_START_HOUR && h < WAKING_END_HOUR;
}

export type MacAlertAction = "offline" | "online" | "none";

export function decideMacAlert(i: { readonly lastBeat: Date | null; readonly alertedFor: Date | null; readonly now: Date }): MacAlertAction {
  if (!i.lastBeat) return "none";
  const silent = i.now.getTime() - i.lastBeat.getTime() > MAC_SILENT_MS;
  if (i.alertedFor) {
    return !silent && i.lastBeat.getTime() > i.alertedFor.getTime() && macOnline(i.lastBeat, i.now) ? "online" : "none";
  }
  return silent && isWakingHoursIst(i.now) ? "offline" : "none";
}

/** "3 h", "10 d", "20 min": the heartbeat age in plain words. */
export function ageLabel(since: Date, now: Date): string {
  const min = Math.max(0, Math.round((now.getTime() - since.getTime()) / 60_000));
  if (min < 60) return `${min} min`;
  if (min < 48 * 60) return `${Math.round(min / 60)} h`;
  return `${Math.floor(min / (24 * 60))} d`;
}

export function offlineLine(lastBeat: Date, now: Date): string {
  return `🖱 Your Mac worker has been silent for ${ageLabel(lastBeat, now)}. CAPTCHA rows wait until it is back. Restart it in Terminal on the Mac:\n<code>${MAC_RESTART_COMMAND}</code>`;
}

export const onlineLine = (): string => "✅ Your Mac worker is back online.";

/** One line for the nightly scoreboard. */
export function heartbeatLine(lastBeat: Date | null, now: Date): string {
  return lastBeat ? `Mac worker: last heartbeat ${ageLabel(lastBeat, now)} ago` : "Mac worker: no heartbeat yet";
}
