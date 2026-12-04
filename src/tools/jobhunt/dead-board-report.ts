/**
 * FounderOS — the weekly dead-board report (T-49)
 * ===============================================
 * Every free sweep says "skipped N dead boards" and nothing acted on the number. This job, once a
 * week: asks every dead board once more (the free board probe, nothing new on the network), revives
 * the ones that answer (board-health.ts drops a board's entry on a good answer), and lists the rest
 * with the reason it is dead and, when the registry has one, a replacement: the same company on
 * another ATS whose board is not dead.
 */
import { mapWithConcurrencyLimit } from "../../core/concurrency.js";
import { DEAD_BOARD_STREAK, boardKey, loadBoardHealth, recordBoardOutcomes, type BoardHealth, type BoardHealthDeps, type BoardOutcome } from "./board-health.js";
import type { BoardFetch } from "./free-ats-source.js";
import type { FreeBoard } from "./free-boards.js";
import { esc, splitForTelegram } from "./telegram-format.js";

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
  const dead = registry.filter((b) => isDead(before, b));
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
  const report = { probed: dead.length, revived, stillDead };
  // One report, split on line boundaries: 140 lines pass Telegram's 4,096-char cap in one message.
  if (dead.length > 0) for (const part of splitForTelegram(formatDeadBoardReport(report))) await deps.send(part);
  return report;
}

/** The report (HTML-escaped; split by the caller): counts, revived list, then each remaining board with its reason and replacement. */
export function formatDeadBoardReport(r: DeadBoardReport): string {
  const lines = [`Dead boards, weekly re-probe: ${r.probed} asked, ${r.revived.length} revived, ${r.stillDead.length} still dead.`];
  if (r.revived.length > 0) lines.push(esc(`Revived: ${r.revived.map((b) => `${b.ats}/${b.token}`).join(", ")}`));
  const withFix = r.stillDead.filter((d) => d.replacement);
  if (withFix.length > 0) {
    lines.push("Replace in docs/strategy/data/free-ats-boards.csv:");
    for (const d of withFix) lines.push(esc(`- ${d.board.name}: ${d.board.ats}/${d.board.token} (${d.reason}) -> ${d.replacement}`));
  }
  const noFix = r.stillDead.filter((d) => !d.replacement);
  if (noFix.length > 0) {
    lines.push("No replacement found:");
    for (const d of noFix) lines.push(esc(`- ${d.board.name}: ${d.board.ats}/${d.board.token} (${d.reason})`));
  }
  return lines.join("\n");
}
