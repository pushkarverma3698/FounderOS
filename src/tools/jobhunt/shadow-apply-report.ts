/**
 * Shadow apply: the one Telegram summary per run (HTML, split rather than cut).
 */

import type { ApplyLane } from "./apply-lane.js";
import { formatAtsTag, type AtsRecord } from "./ats-record.js";
import { esc } from "./telegram-format.js";

export interface ShadowRoutedRow {
  readonly company: string;
  readonly title: string;
  readonly profileId: string;
  readonly lane: ApplyLane;
  readonly reason: string;
  readonly ats?: AtsRecord;
}

const MAX_MESSAGE_CHARS = 3500;
const LANE_LABEL: Readonly<Record<ApplyLane, string>> = { auto: "auto", needs_you: "needs you", hand_off: "hand-off" };

/**
 * Action-first header, then a line per role. Never drops a row.
 * Returns null when nothing needs the founder (needs-you 0 and hand-off 0): that run is logged only (T-82).
 * `gate: false` is for rows already filtered as urgent (an auto-send in his name or one that broke).
 */
export function formatShadowSummary(rows: readonly ShadowRoutedRow[], gate = true): string[] | null {
  if (rows.length === 0) return null;
  const count = (lane: ApplyLane): number => rows.filter((r) => r.lane === lane).length;
  const handOff = count("hand_off");
  const needsYou = count("needs_you");
  if (gate && handOff === 0 && needsYou === 0) return null;
  const role = (n: number): string => `${n} ${n === 1 ? "role" : "roles"}`;
  const actions = [
    ...(handOff > 0 ? [`${role(handOff)} to hand off`] : []),
    ...(needsYou > 0 ? [`${role(needsYou)} ${needsYou === 1 ? "needs" : "need"} you`] : []),
  ];
  const header = `<b>${actions.length > 0 ? actions.join(", ") : `${role(rows.length)} sent or failed`}</b>`;
  const lines = rows.map(
    (r) => `• <b>${esc(r.company)}</b>, ${esc(r.title)} (${esc(r.profileId)}): ${LANE_LABEL[r.lane]} — ${esc(r.reason)}${r.ats ? ` [${esc(formatAtsTag(r.ats))}]` : ""}`,
  );
  const messages: string[] = [];
  let current = header;
  for (const line of lines) {
    if (current.length + line.length + 1 > MAX_MESSAGE_CHARS && current !== header && current.length > 0) {
      messages.push(current);
      current = "";
    }
    current = current === "" ? line : `${current}\n${line}`;
  }
  messages.push(current);
  return messages;
}

/** Reason text of a row that was auto-sent (with the outcome) or whose auto-send broke. */
export const AUTO_SENT_PREFIX = "auto-sent:";
export const AUTO_SEND_FAILED_MARK = "auto-send failed:";

/** Rows he hears about right away when the evening digest lists what waits: a send in his name, or one that broke. */
export function urgentShadowRows(rows: readonly ShadowRoutedRow[]): ShadowRoutedRow[] {
  return rows.filter((r) => r.reason.startsWith(AUTO_SENT_PREFIX) || r.reason.includes(AUTO_SEND_FAILED_MARK));
}
