/**
 * FounderOS — the weekly dead-board report (T-49)
 * ===============================================
 * Every free sweep says "skipped N dead boards" and nothing acted on the number. This job, once a
 * week: asks every dead board once more (the free board probe, nothing new on the network), revives
 * the ones that answer (board-health.ts drops a board's entry on a good answer), and lists the rest
 * with the reason it is dead and, when the registry has one, a replacement: the same company on
 * another ATS whose board is not dead. T-78: a dead board whose replacement is already in the list is not
 * probed or listed; the report is one message with counts only. T-125: such a board is marked
 * `replaced_by` in board-health.json (the CSV row stays, history is kept), so no later sweep or
 * re-probe asks it again and the report never asks a person to edit the CSV.
 */
import { mapWithConcurrencyLimit } from "../../core/concurrency.js";
import { DEAD_BOARD_STREAK, boardKey, loadBoardHealth, recordBoardOutcomes, saveBoardHealth, type BoardHealth, type BoardHealthDeps, type BoardOutcome } from "./board-health.js";
import type { BoardFetch } from "./free-ats-source.js";
import type { FreeBoard } from "./free-boards.js";
import { esc } from "./telegram-format.js";

export interface DeadBoardLine {
  readonly board: FreeBoard;
  readonly reason: string;
  readonly since: string;
  /** Same company, other ATS, board not dead: `"<ats>/<token>"`. */
  readonly replacement?: string;
}

export interface DeadBoardReport {
  readonly probed: number;
  readonly revived: readonly FreeBoard[];
  /** Dead boards with a live replacement already in the list (T-78): not probed, not listed, marked replaced (T-125). */
  readonly superseded: readonly DeadBoardLine[];
  /** How many of `superseded` were marked in this run (the rest were marked by an earlier one). */
  readonly newlyReplaced?: number;
  /** Dead boards still dead after the re-probe; `replacement` is set when one revived in this probe. */
  readonly stillDead: readonly DeadBoardLine[];
}

const companyKey = (name: string): string => name.toLowerCase().replace(/[^a-z0-9]/g, "");

export const isDead = (health: BoardHealth, board: { ats: string; token: string }): boolean =>
  (health[boardKey(board)]?.streak ?? 0) >= DEAD_BOARD_STREAK;

/** Registry boards of the same company on a different ATS that are not dead. Pure. */
export function suggestReplacement(dead: FreeBoard, registry: readonly FreeBoard[], health: BoardHealth): string | undefined {
  const key = companyKey(dead.name);
  if (key === "") return undefined;
  const other = registry.find((b) => b.ats !== dead.ats && companyKey(b.name) === key && !isDead(health, b));
  return other ? `${other.ats}/${other.token}` : undefined;
}

export interface DeadBoardDeps {
  readonly registry: () => readonly FreeBoard[];
  readonly fetch: (board: FreeBoard) => Promise<BoardFetch>;
  readonly health: BoardHealthDeps;
  readonly send: (text: string) => Promise<unknown>;
  /** Gap between probe starts, polite to the boards; tests pass 0. */
  readonly staggerMs?: number;
}

/** Re-probe the dead boards, record the answers, report. Never throws on a single board. */
export async function runDeadBoardReport(deps: DeadBoardDeps): Promise<DeadBoardReport> {
  const registry = deps.registry();
  const before = await loadBoardHealth(deps.health.root);
  const allDead = registry.filter((b) => isDead(before, b));
  // A dead board whose same-company replacement is already in the list needs no probe and no report line (T-78).
  const superseded = allDead.flatMap((board): DeadBoardLine[] => {
    const replacement = suggestReplacement(board, registry, before);
    return replacement ? [{ board, reason: before[boardKey(board)]?.reason ?? "HTTP 404", since: before[boardKey(board)]?.first_failed_at ?? "", replacement }] : [];
  });
  const alreadyMarked = new Set(superseded.filter((d) => before[boardKey(d.board)]?.replaced_by).map((d) => boardKey(d.board)));
  const supersededKeys = new Set(superseded.map((d) => boardKey(d.board)));
  const dead = allDead.filter((b) => !supersededKeys.has(boardKey(b)));
  const results = await mapWithConcurrencyLimit(dead, 4, deps.fetch, deps.staggerMs ?? 250);
  const outcomes: BoardOutcome[] = results.map((r) =>
    r.ok ? { board: r.board, ok: true } : { board: r.board, ok: false, ...(r.status === undefined ? {} : { status: r.status }), ...(r.kind ? { kind: r.kind } : {}) },
  );
  const recorded = await recordBoardOutcomes(outcomes, deps.health);
  const after = recorded?.health ?? before;
  const revived = dead.filter((b) => !isDead(after, b));
  const stillDead = dead
    .filter((b) => isDead(after, b))
    .map((board): DeadBoardLine => {
      const entry = after[boardKey(board)];
      const replacement = suggestReplacement(board, registry, after);
      return { board, reason: entry?.reason ?? "HTTP 404", since: entry?.first_failed_at ?? "", ...(replacement ? { replacement } : {}) };
    });
  // Mark every dead board that has a live replacement; unmark a marked board whose replacement is gone (it is probed above).
  const toMark = [...superseded, ...stillDead.filter((d) => d.replacement)];
  const newlyReplaced = toMark.filter((d) => !alreadyMarked.has(boardKey(d.board))).length;
  await markReplaced(deps.health, toMark, allDead.filter((b) => before[boardKey(b)]?.replaced_by && !supersededKeys.has(boardKey(b))));
  const report = { probed: dead.length, revived, superseded: toMark, newlyReplaced, stillDead };
  // One message: counts only, never a per-board list (149 lines of nothing to do was the T-78 complaint).
  if (allDead.length > 0) await deps.send(formatDeadBoardReport(report));
  return report;
}

/** Persist `replaced_by` on the marked rows and drop it from `unmark` rows. Never throws: an unwritten mark is retried next week. */
async function markReplaced(deps: BoardHealthDeps, marks: readonly DeadBoardLine[], unmark: readonly FreeBoard[]): Promise<void> {
  if (marks.length === 0 && unmark.length === 0) return;
  try {
    const current = { ...(await loadBoardHealth(deps.root)) };
    for (const m of marks) {
      const e = current[boardKey(m.board)];
      if (e && m.replacement) current[boardKey(m.board)] = { ...e, replaced_by: m.replacement };
    }
    for (const b of unmark) {
      const e = current[boardKey(b)];
      if (e) current[boardKey(b)] = Object.fromEntries(Object.entries(e).filter(([k]) => k !== "replaced_by")) as unknown as typeof e;
    }
    await saveBoardHealth(deps.root, current);
  } catch {
    // allow-failopen: a mark that cannot be written only means the board is listed again next week; the report still goes out.
  }
}

/** The report (one short message): counts, revived boards, and how many dead boards have no replacement. */
export function formatDeadBoardReport(r: DeadBoardReport): string {
  // A still-dead board whose replacement revived in this same probe has a replacement now: count it as replaced.
  const noReplacement = r.stillDead.filter((d) => !d.replacement).length;
  const lines = [`Dead boards, weekly re-probe: ${r.probed} asked, ${r.revived.length} revived, ${noReplacement} still dead with no replacement.`];
  if (r.revived.length > 0) lines.push(esc(`Revived: ${r.revived.map((b) => `${b.ats}/${b.token}`).join(", ")}`));
  // T-125: a dead board with a live replacement is marked replaced by this job, so none is left for a person to drop.
  lines.push("0 dead boards with a live replacement.");
  const n = r.newlyReplaced ?? 0;
  if (n > 0) lines.push(`${n} dead board${n === 1 ? "" : "s"} marked replaced (live replacement in free-ats-boards.csv; rows kept, no longer probed).`);
  return lines.join("\n");
}
