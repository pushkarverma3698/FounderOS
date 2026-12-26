/**
 * Whether the Apify sources are on (T-114). A rejected token is a state, not a daily failure: the chat hears
 * once when it turns off and once when it is back, and the scoreboard shows it. The state is a file under
 * dataRoot() because the sweep runs once a day and a deploy restarts the bot.
 */
import fs from "node:fs";
import path from "node:path";

import { childLogger } from "../../infra/logger.js";
import { dataRoot } from "../../core/data-root.js";

const log = childLogger({ module: "jobhunt:apify-state" });
const stateFile = (): string => path.join(dataRoot(), "apify-off.json");

export const APIFY_OFF_MESSAGE =
  "⚠ Apify sources are off: the token was rejected. Board sweeps keep screening; Apify postings stay at zero until a valid token is set.";
export const APIFY_BACK_MESSAGE = "✅ Apify sources are back on: the token is accepted again.";

/** True while the last sweep found the token rejected. A missing or unreadable file reads as on. */
export function isApifyOff(): boolean {
  return fs.existsSync(stateFile());
}

/** Records this sweep's state and says whether it changed: the one moment to tell the chat. */
export function recordApifyState(off: boolean): "went_off" | "came_back" | "unchanged" {
  const was = isApifyOff();
  if (was === off) return "unchanged";
  try {
    if (off) {
      fs.mkdirSync(path.dirname(stateFile()), { recursive: true });
      fs.writeFileSync(stateFile(), JSON.stringify({ at: Date.now() }), { mode: 0o600 });
    } else fs.rmSync(stateFile(), { force: true });
  } catch (err) {
    // allow-failopen: without the record the next sweep repeats the line; one extra message beats silence.
    log.warn({ err: (err as Error).message }, "Apify state could not be written");
  }
  return off ? "went_off" : "came_back";
}
