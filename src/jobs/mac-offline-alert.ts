/** T-60: the cron that sends the Mac-offline and Mac-back lines. The rules are pure (tools/jobhunt/mac-offline-alert.ts). */

import { decideMacAlert, offlineLine, onlineLine, type MacAlertAction } from "../tools/jobhunt/mac-offline-alert.js";

export interface MacAlertDeps {
  readonly lastBeat: () => Promise<Date | null>;
  readonly alertedFor: () => Promise<Date | null>;
  readonly setAlertedFor: (at: Date | null) => Promise<void>;
  readonly send: (text: string) => Promise<unknown>;
}

/** The state is written after a successful send, so a failed send is retried on the next tick. */
export async function runMacOfflineAlert(deps: MacAlertDeps, now: Date = new Date()): Promise<MacAlertAction> {
  const [lastBeat, alertedFor] = await Promise.all([deps.lastBeat(), deps.alertedFor()]);
  const action = decideMacAlert({ lastBeat, alertedFor, now });
  if (action === "offline" && lastBeat) {
    await deps.send(offlineLine(lastBeat, now));
    await deps.setAlertedFor(lastBeat);
  } else if (action === "online") {
    await deps.send(onlineLine());
    await deps.setAlertedFor(null);
  }
  return action;
}

export async function runMacOfflineAlertJob(): Promise<MacAlertAction> {
  const q = await import("../db/mac-worker-queries.js");
  const { sendToJobsChat } = await import("../infra/telegram-send.js");
  return runMacOfflineAlert({
    lastBeat: q.getLastMacBeat,
    alertedFor: q.getMacAlertedFor,
    setAlertedFor: q.setMacAlertedFor,
    send: (t) => sendToJobsChat(t, "HTML"),
  });
}
