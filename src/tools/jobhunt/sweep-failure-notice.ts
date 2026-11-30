/**
 * "Job sweep failed" once, not every day (T-32): the same Apify refusal went out daily for weeks.
 * The last delivered failure is a file under dataRoot(), because the sweep runs once a day and a deploy restarts the bot.
 */
import fs from "node:fs";
import path from "node:path";

import { childLogger } from "../../infra/logger.js";
import { dataRoot } from "../../core/data-root.js";

const log = childLogger({ module: "jobhunt:sweep-failure-notice" });

/** An unchanged failure is repeated after this long, so a sweep that stays broken is not forgotten. */
export const SWEEP_FAILURE_REMINDER_MS = 7 * 24 * 60 * 60 * 1000;

const stateFile = (): string => path.join(dataRoot(), "sweep-failure-notice.json");

/** Same cause, same key: source counts and order differ from day to day, HTTP codes do not. */
export function sweepFailureKey(lines: readonly string[]): string {
  return [...lines].map((l) => l.replace(/\b(?![1-5]\d\d\b)\d+\b/g, "#")).sort().join("\n");
}

function readLast(): { readonly key: string; readonly at: number } | null {
  try {
    const raw: unknown = JSON.parse(fs.readFileSync(stateFile(), "utf8"));
    if (typeof raw !== "object" || raw === null) return null;
    const { key, at } = raw as { key?: unknown; at?: unknown };
    return typeof key === "string" && typeof at === "number" ? { key, at } : null;
  } catch {
    // allow-failopen: no readable record means the failure is sent; a repeat is better than silence.
    return null;
  }
}

/** True when this failure is new, changed, or was last reported a reminder period ago. */
export function sweepFailureDue(lines: readonly string[], now: Date): boolean {
  const last = readLast();
  return last === null || last.key !== sweepFailureKey(lines) || now.getTime() - last.at >= SWEEP_FAILURE_REMINDER_MS;
}

/** Call only after Telegram accepted the message, so a failed send is retried by the next sweep. */
export function recordSweepFailure(lines: readonly string[], now: Date): void {
  try {
    fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
    fs.writeFileSync(stateFile(), JSON.stringify({ key: sweepFailureKey(lines), at: now.getTime() }), { mode: 0o600 });
  } catch (err) {
    // allow-failopen: without the record the next failed sweep is reported again.
    log.warn({ err: (err as Error).message }, "Sweep failure record could not be written");
  }
}

/** A working sweep: the next failure is new, even when it reads the same. */
export function clearSweepFailure(): void {
  try {
    fs.rmSync(stateFile(), { force: true });
  } catch (err) {
    // allow-failopen: a stale record delays one repeat by at most the reminder period.
    log.warn({ err: (err as Error).message }, "Sweep failure record could not be cleared");
  }
}
