/**
 * Weekly retirement pass for agent-written brain rows (T-160). ACTIVE ide_mcp rows grew 501 -> 809 in a month and the
 * nightly near-duplicate rule (brain-prune.ts) only sees same-type rows within 7 days at cosine > 0.97.
 *
 * Two rules, both mark SUPERSEDED only (never delete, reversible) and both record why:
 *  1. run-status notes older than 14 days.
 *  2. a later note in the SAME project, any age, similar enough to be about the same thing, that a model judges
 *     to replace the older one. Anything but an explicit REPLACED means keep.
 * Docs rows are never read here (source = ide_mcp only). The judge uses the worker chain (free models), no paid call.
 */
import { and, eq, sql } from "drizzle-orm";
import { db } from "./client.js";
import { brainMemories } from "./schema.js";
import { IDE_SOURCE, cosine, markSuperseded } from "./brain-prune.js";

export const RUN_STATUS_MAX_AGE_MS = 14 * 24 * 60 * 60 * 1000;
export const CANDIDATE_COSINE = 0.8;
export const MAX_JUDGED_PAIRS = 60;

export interface RetireRow {
  id: string;
  project: string;
  content: string;
  createdAt: Date;
  embedding: number[];
  tags: string[];
  /** Ids of newer notes already judged KEEP against this one; those pairs are not asked again. */
  checked: string[];
}

export interface Pair {
  older: RetireRow;
  newer: RetireRow;
  cosine: number;
}

export type Verdict = "replaced" | "keep";
export type Judge = (older: string, newer: string) => Promise<Verdict>;

export interface Retirement {
  id: string;
  /** The row that replaced it. */
  supersededBy: string;
  reason: string;
}

const RUN_STATUS_TAGS = new Set(["run-status", "run-log", "routine-run"]);
const RUN_STATUS_START = /^\s*(run[- ](status|log)|routine run|started nothing|status:)/i;

export function isRunStatus(r: Pick<RetireRow, "content" | "tags">): boolean {
  return r.tags.some((t) => RUN_STATUS_TAGS.has(t.toLowerCase())) || RUN_STATUS_START.test(r.content);
}

/** Run-status notes older than 14 days that a later run-status note of the same project replaced. The newest one stays: it is the current state. */
export function findStaleRunStatus(rows: readonly RetireRow[], now: Date): Retirement[] {
  const status = rows.filter(isRunStatus);
  const out: Retirement[] = [];
  for (const r of status) {
    if (now.getTime() - r.createdAt.getTime() <= RUN_STATUS_MAX_AGE_MS) continue;
    const later = status
      .filter((o) => o.project === r.project && o.createdAt > r.createdAt)
      .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime())[0];
    if (!later) continue;
    out.push({ id: r.id, supersededBy: later.id, reason: "run-status note older than 14 days" });
  }
  return out;
}

/** Same project, any age, cosine at or above the candidate floor; closest first, capped so one run stays small. */
export function findCandidatePairs(rows: readonly RetireRow[], max = MAX_JUDGED_PAIRS): Pair[] {
  // Pairs already judged KEEP are dropped before the cap, so each run reaches new pairs and the pass keeps making progress.
  const pairs: Pair[] = [];
  for (let i = 0; i < rows.length; i++) {
    for (let j = i + 1; j < rows.length; j++) {
      const a = rows[i]!;
      const b = rows[j]!;
      if (a.project !== b.project || a.createdAt.getTime() === b.createdAt.getTime()) continue;
      const c = cosine(a.embedding, b.embedding);
      if (c < CANDIDATE_COSINE) continue;
      const [older, newer] = a.createdAt < b.createdAt ? [a, b] : [b, a];
      if (older.checked.includes(newer.id)) continue;
      pairs.push({ older, newer, cosine: c });
    }
  }
  return pairs.sort((x, y) => y.cosine - x.cosine).slice(0, max);
}

/** Only an answer that starts with REPLACED retires a row; unsure, malformed or empty means keep. */
export function parseVerdict(text: string): Verdict {
  return /^\W*replaced\b/i.test(text.trim()) ? "replaced" : "keep";
}

export function judgePrompt(older: string, newer: string): string {
  return [
    "Two notes from the same project. NEWER was written after OLDER.",
    "Answer REPLACED only if NEWER states something that makes OLDER no longer true (a changed decision, a fixed bug, a new value for the same fact).",
    "If both can be true at once, if they cover different things, or if you are unsure, answer KEEP.",
    "Reply with one word: REPLACED or KEEP.",
    `OLDER:\n${older.slice(0, 1500)}`,
    `NEWER:\n${newer.slice(0, 1500)}`,
  ].join("\n\n");
}

export interface Plan {
  retirements: Retirement[];
  /** Pairs judged KEEP; persisted so they are not judged again. */
  keeps: { olderId: string; newerId: string }[];
  judged: number;
  kept: number;
  /** True when the time budget ended the run before every candidate pair was judged. */
  cutShort: boolean;
}

/**
 * Pure plan: run-status expiry first, then judged pairs. A row retired once is not judged again; a retired row never
 * replaces another, and a row that replaced another is never retired later in the same run (no chain to a SUPERSEDED row).
 */
export async function planRetirements(rows: readonly RetireRow[], judge: Judge, now: Date, budgetMs = 8 * 60 * 1000): Promise<Plan> {
  const retirements = findStaleRunStatus(rows, now);
  const retired = new Set(retirements.map((r) => r.id));
  const replacers = new Set(retirements.map((r) => r.supersededBy));
  const keeps: Plan["keeps"] = [];
  let judged = 0;
  let cutShort = false;
  const started = Date.now();
  for (const p of findCandidatePairs(rows.filter((r) => !retired.has(r.id)))) {
    if (retired.has(p.older.id) || retired.has(p.newer.id) || replacers.has(p.older.id)) continue;
    if (Date.now() - started > budgetMs) {
      cutShort = true;
      break;
    }
    judged++;
    let v: Verdict = "keep";
    let failed = false;
    try {
      v = await judge(p.older.content, p.newer.content);
    } catch {
      // allow-failopen: a judge error keeps the row (the reversible side) and is asked again next week
      failed = true;
    }
    if (v === "replaced") {
      retired.add(p.older.id);
      replacers.add(p.newer.id);
      retirements.push({ id: p.older.id, supersededBy: p.newer.id, reason: `replaced by a later note in ${p.older.project} (cosine ${p.cosine.toFixed(2)})` });
    } else if (!failed) keeps.push({ olderId: p.older.id, newerId: p.newer.id });
  }
  return { retirements, keeps, judged, kept: keeps.length, cutShort };
}

export async function modelJudge(older: string, newer: string): Promise<Verdict> {
  const { invokeWorkerWithFallbacks } = await import("../agents/worker-invoke.js");
  const res = await invokeWorkerWithFallbacks([{ role: "user", content: judgePrompt(older, newer) }]);
  return parseVerdict(typeof res.content === "string" ? res.content : JSON.stringify(res.content));
}

export async function loadActiveAgentRows(): Promise<RetireRow[]> {
  const rows = await db
    .select({ id: brainMemories.id, project: brainMemories.project, content: brainMemories.content, createdAt: brainMemories.created_at, embedding: brainMemories.embedding, metadata: brainMemories.metadata })
    .from(brainMemories)
    .where(and(eq(brainMemories.source, IDE_SOURCE), eq(brainMemories.status, "ACTIVE")));
  const out: RetireRow[] = [];
  for (const r of rows) {
    if (!r.embedding || !r.createdAt || !r.project) continue;
    const tags = Array.isArray(r.metadata?.["tags"]) ? (r.metadata["tags"] as unknown[]).filter((t): t is string => typeof t === "string") : [];
    const raw = r.metadata?.["retire_checked"];
    const checked = Array.isArray(raw) ? (raw as unknown[]).filter((t): t is string => typeof t === "string") : [];
    out.push({ id: r.id, project: r.project, content: r.content, createdAt: r.createdAt, embedding: r.embedding, tags, checked });
  }
  return out;
}

/** Records KEEP verdicts on the older row (`retire_checked`), so the next pass skips the pair. Status is untouched. */
export async function recordKeeps(keeps: Plan["keeps"]): Promise<void> {
  const byOlder = new Map<string, string[]>();
  for (const k of keeps) byOlder.set(k.olderId, [...(byOlder.get(k.olderId) ?? []), k.newerId]);
  for (const [id, newer] of byOlder) {
    await db
      .update(brainMemories)
      .set({ metadata: sql`jsonb_set(coalesce(${brainMemories.metadata}, '{}'::jsonb), '{retire_checked}', coalesce(${brainMemories.metadata}->'retire_checked', '[]'::jsonb) || ${JSON.stringify(newer)}::jsonb)` })
      .where(and(eq(brainMemories.id, id), eq(brainMemories.source, IDE_SOURCE)));
  }
}

export async function applyRetirements(list: readonly Retirement[], now: Date): Promise<number> {
  let n = 0;
  for (const r of list) {
    n += await markSuperseded(r.id, r.supersededBy, { retired_reason: r.reason, retired_by: "brain-retire", retired_at: now.toISOString() });
  }
  return n;
}
