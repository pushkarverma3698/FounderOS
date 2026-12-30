/**
 * Brain upkeep for agent-written rows (T-73). Agents write rows with source = "ide_mcp" (remember / save_decision /
 * save_bug); nothing retired them, so 16 near-identical run logs stayed ACTIVE until a manual cleanup on 2026-12-08.
 * Search skips SUPERSEDED rows (src/db/rag-search.ts), so marking is enough: no row is deleted.
 *
 * Pure rule first (`findNearDuplicates`, unit-tested on arrays), then the two collectors that touch the database.
 * Docs rows (source docs/...) are never touched here: their status comes from the file header (scripts/sync-turicks-brain.ts).
 */
import { and, eq, sql } from "drizzle-orm";
import { db } from "./client.js";
import { brainMemories } from "./schema.js";

export const IDE_SOURCE = "ide_mcp";
export const NEAR_DUPLICATE_COSINE = 0.97;
export const NEAR_DUPLICATE_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export interface PruneRow {
  id: string;
  memoryType: string;
  createdAt: Date;
  embedding: number[];
}

export interface Supersession {
  /** The older row to mark SUPERSEDED. */
  id: string;
  /** The newer near-duplicate that stays ACTIVE. */
  supersededBy: string;
}

export function cosine(a: number[], b: number[]): number {
  if (a.length !== b.length || a.length === 0) return 0;
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < a.length; i++) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  return na === 0 || nb === 0 ? 0 : dot / Math.sqrt(na * nb);
}

/**
 * Same memory type, created within 7 days of each other, cosine above 0.97: the older row is superseded, the newest of
 * the group is kept. Newest-first, so a chain of run logs collapses onto its last entry.
 */
export function findNearDuplicates(rows: readonly PruneRow[]): Supersession[] {
  const sorted = [...rows].sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime());
  const marked = new Set<string>();
  const out: Supersession[] = [];
  for (let i = 0; i < sorted.length; i++) {
    const keep = sorted[i]!;
    if (marked.has(keep.id)) continue;
    for (let j = i + 1; j < sorted.length; j++) {
      const old = sorted[j]!;
      if (marked.has(old.id) || old.memoryType !== keep.memoryType) continue;
      if (keep.createdAt.getTime() - old.createdAt.getTime() > NEAR_DUPLICATE_WINDOW_MS) continue;
      if (cosine(keep.embedding, old.embedding) > NEAR_DUPLICATE_COSINE) {
        marked.add(old.id);
        out.push({ id: old.id, supersededBy: keep.id });
      }
    }
  }
  return out;
}

/** Marks one ACTIVE ide_mcp row SUPERSEDED; `extra` is merged into its metadata (T-160 records the reason there). */
export async function markSuperseded(id: string, supersededBy: string | null, extra: Record<string, unknown> = {}): Promise<number> {
  const res = await db
    .update(brainMemories)
    .set({
      status: "SUPERSEDED",
      updated_at: new Date(),
      metadata: sql`coalesce(${brainMemories.metadata}, '{}'::jsonb) || ${JSON.stringify({ ...(supersededBy ? { superseded_by: supersededBy } : {}), ...extra })}::jsonb`,
    })
    .where(and(eq(brainMemories.id, id), eq(brainMemories.source, IDE_SOURCE), eq(brainMemories.status, "ACTIVE")))
    .returning({ id: brainMemories.id });
  return res.length;
}

/** `supersedes=<id>` on remember / save_decision: marks that agent-written row SUPERSEDED. Returns false when nothing matched. */
export async function supersedeMemory(oldId: string, newId: string): Promise<boolean> {
  if (!UUID_RE.test(oldId) || oldId === newId) return false;
  return (await markSuperseded(oldId, newId)) > 0;
}

/** Nightly step: marks near-duplicate ACTIVE ide_mcp rows SUPERSEDED. Returns how many it marked. */
export async function pruneNearDuplicates(): Promise<number> {
  const rows = await db
    .select({ id: brainMemories.id, memoryType: brainMemories.memory_type, createdAt: brainMemories.created_at, embedding: brainMemories.embedding })
    .from(brainMemories)
    .where(and(eq(brainMemories.source, IDE_SOURCE), eq(brainMemories.status, "ACTIVE")));
  const usable: PruneRow[] = [];
  for (const r of rows) if (r.embedding && r.createdAt) usable.push({ id: r.id, memoryType: r.memoryType, createdAt: r.createdAt, embedding: r.embedding });
  let n = 0;
  for (const s of findNearDuplicates(usable)) n += await markSuperseded(s.id, s.supersededBy);
  return n;
}

