/**
 * pgvector nearest-neighbour search over the isolated RAG tables.
 * Replaces the old ChromaDB HTTP calls. The table name is validated against a
 * hard allowlist before being interpolated into SQL — this both enforces the
 * ADR-013/015 store boundary and prevents SQL injection via table name.
 */
import { sql } from "drizzle-orm";
import { db } from "./client.js";
import { tokenizeQuery, scoreByTerms, rankByTerms } from "./keyword-search.js";

// research_cache holds business-public web findings (not personal data), so it
// sits alongside brain_memories on the right side of the ADR-013/015 firewall.
//
// turicks_brain is deliberately absent. ADR-038 moved brain:sync and every
// reader onto brain_memories; the old table is frozen (no writer since
// 2026-09-05) but still full, so admitting it here would let a new reader answer
// from rows that can never refresh, with no error. The table itself stays until
// the founder approves a drop — refusing to read it needs no migration.
export const ALLOWED_RAG_TABLES = new Set(["personal_rag", "brain_memories", "research_cache"] as const);
export type RagTable = "personal_rag" | "brain_memories" | "research_cache";

export interface RagHit {
  content: string;
  metadata: Record<string, unknown>;
  score: number; // cosine similarity in [0,1], higher = closer
  /** brain_memories only — undefined for personal_rag/research_cache. */
  memory_type?: string;
  project?: string | null;
  /** brain_memories only: the `source` column (e.g. "ide_mcp" for agent-written rows). */
  source?: string | null;
  /** brain_memories only: when the row was written. */
  created_at?: Date | string | null;
  /**
   * Cosine similarity from the vector leg. Unset on keyword-only hits, whose `score` is a term-overlap fraction
   * and not comparable. The abstain (src/db/brain-hit-view.ts) reads this, never `score`.
   */
  cosine?: number;
}

/** Metadata-column equality filter, ANDed onto a search's WHERE clause. */
interface RagFilter {
  entry_type?: string;
  /** brain_memories only: the real `memory_type` column (decision/bug/note/architecture/...). */
  memory_type?: string;
  /** brain_memories only: the real `project` column — scopes results to one project (e.g. "oplify"), or to any of several spellings of it (T-22). */
  project?: string | string[];
  /** brain_memories only: drop rows with `metadata.visibility = 'founder'` (Mac capture, AG-027). Set for every non-founder-DM caller. */
  excludeFounderOnly?: boolean;
}

/** One tag keeps `project = $n`; several spellings (a tag plus its aliases) become `project IN (...)`. Leading space like the other fragments. */
function projectClause(project: string | string[] | undefined) {
  const tags = project === undefined ? [] : Array.isArray(project) ? project : [project];
  if (tags.length === 0 || tags.every((t) => t === "")) return sql``;
  if (tags.length === 1) return sql` AND project = ${tags[0]}`;
  return sql` AND project IN (${sql.join(tags.map((t) => sql`${t}`), sql`, `)})`;
}

/** Throws if `table` is not one of the allowed RAG tables. */
export function assertAllowedRagTable(table: string): asserts table is RagTable {
  if (!ALLOWED_RAG_TABLES.has(table as RagTable)) {
    throw new Error(`"${table}" is not an allowed RAG table`);
  }
}

/**
 * `memory_type`/`project` are real columns on `brain_memories` only — the other
 * RAG tables don't have them. Guard here so a misused filter fails with a
 * clear message instead of a Postgres "column does not exist" from deep in a
 * template literal.
 */
function assertColumnFiltersSupported(table: RagTable, filter?: RagFilter): void {
  if (table === "brain_memories") return;
  if (filter?.memory_type || filter?.project || filter?.excludeFounderOnly) {
    throw new Error(`memory_type/project filters require table "brain_memories", got "${table}" (excludeFounderOnly needs it too)`);
  }
}

/**
 * brain_memories only (the other tables have no `status` column): rows marked SUPERSEDED or ARCHIVED are not returned.
 * STALE stays searchable. Leading space, like the filter fragments it is appended to.
 */
function liveRowsClause(table: RagTable) {
  return table === "brain_memories" ? sql` AND status NOT IN ('SUPERSEDED', 'ARCHIVED')` : sql``;
}

/**
 * Group-chat privacy (AG-027, audit F3): rows the Mac wrote with `visibility: founder` are served to the founder's DM only.
 * A row with no visibility key stays visible, so every pre-existing row keeps its behaviour. Leading space, like the fragments around it.
 */
function visibilityClause(table: RagTable, filter?: RagFilter) {
  return table === "brain_memories" && filter?.excludeFounderOnly
    ? sql` AND COALESCE(metadata->>'visibility', 'all') <> 'founder'`
    : sql``;
}

/** The schema these stores actually live in — see {@link ragTableRef}. */
const RAG_SCHEMA = "brain";

/**
 * Resolve a RAG table to an explicit `brain.<table>` reference.
 *
 * These queries used to name the table unqualified and let `search_path` resolve
 * it. The dev database holds an empty `agents.turicks_brain` alongside the real
 * `brain.turicks_brain`, and the connection sets
 * `search_path=agents,brain,public` — so `FROM turicks_brain` bound to the empty
 * copy and every vector search returned zero rows. No error, no warning: the
 * caller cannot tell "nothing matched" from "you queried the wrong table".
 *
 * Qualifying the schema removes the ambiguity entirely rather than depending on
 * table ordering in a session variable set somewhere else. turicks_brain has since
 * left the allowlist; the qualification still guards every table that remains,
 * each of which can be shadowed by an `agents.` copy the same way.
 */
export function ragTableRef(table: RagTable): { schema: string; table: RagTable } {
  assertAllowedRagTable(table);
  return { schema: RAG_SCHEMA, table };
}

/**
 * Return the top-k rows from `table` nearest to `queryEmbedding` by cosine
 * distance. score = 1 - cosine_distance.
 */
export async function searchRagTable(
  table: RagTable,
  queryEmbedding: number[],
  topK: number,
  opts?: { filter?: RagFilter },
): Promise<RagHit[]> {
  assertAllowedRagTable(table);
  assertColumnFiltersSupported(table, opts?.filter);
  const vec = `[${queryEmbedding.join(",")}]`;
  const limit = Math.min(Math.max(topK, 1), 10);
  const entryType = opts?.filter?.entry_type;
  const memoryType = opts?.filter?.memory_type;
  const project = opts?.filter?.project;
  // Leading space on every fragment: they concatenate directly with no
  // separator, so back-to-back fragments (e.g. memory_type + project both
  // set) would otherwise glue a bound param straight onto the next "AND"
  // (`$2AND project`) — invalid syntax Postgres reports as "trailing junk
  // after parameter". Caught live against real Postgres, not by the mocked
  // unit tests (see tests/unit/db/rag-search-filters.test.ts).
  const filterClause = sql`${entryType ? sql` AND metadata->>'entry_type' = ${entryType}` : sql``}${
    memoryType ? sql` AND memory_type = ${memoryType}` : sql``
  }${projectClause(project)}${liveRowsClause(table)}${visibilityClause(table, opts?.filter)}`;
  const isBrainMemories = table === "brain_memories";
  const extraCols = isBrainMemories ? sql`, memory_type, project, source, created_at` : sql``;
  // sql.identifier() safely quotes the (already allowlisted) table name.
  const rows = await db.execute(sql`
    SELECT content, metadata${extraCols}, 1 - (embedding <=> ${vec}::vector) AS score
    FROM ${sql.identifier(RAG_SCHEMA)}.${sql.identifier(table)}
    WHERE embedding IS NOT NULL
    ${filterClause}
    ORDER BY embedding <=> ${vec}::vector
    LIMIT ${limit}
  `);
  // postgres.js driver (drizzle-orm/postgres-js): db.execute returns a RowList,
  // an array-like of row objects directly (NOT a { rows } wrapper like pg).
  return (
    rows as unknown as Array<{
      content: string;
      metadata: Record<string, unknown> | null;
      score: number;
      memory_type?: string;
      project?: string | null;
      source?: string | null;
      created_at?: Date | string | null;
    }>
  ).map((r) => ({
    content: r.content,
    metadata: r.metadata ?? {},
    score: Number(r.score),
    cosine: Number(r.score),
    ...(isBrainMemories
      ? { memory_type: r.memory_type, project: r.project, source: r.source, created_at: r.created_at }
      : {}),
  }));
}

/**
 * Keyword search over the SAME rag table as {@link searchRagTable}, using only
 * the `content` column (schema-safe — no tsvector/GIN assumption). The query is
 * tokenised into significant terms; rows matching ANY term are fetched (ILIKE
 * OR), ranked by term overlap IN SQL, and only then truncated. This is the
 * keyword half of hybrid retrieval (spec §1.1 F2) and the fallback when the
 * embedder is down (F1).
 *
 * The ranking has to happen in SQL because the pre-filter is what truncates.
 * This query used to apply `LIMIT` to an unordered OR-match, which let Postgres
 * return ANY rows that matched a single term; `rankByTerms` then ranked that
 * arbitrary sample precisely. Measured on prod 2026-08-19: one golden query
 * matched 255 of 478 chunks, 20 survived at random, and keyword-only recall@5
 * was 0.0% across all 37 golden queries — with no error and no empty result to
 * make it visible. See tests/unit/db/keyword-rag-ranking.test.ts.
 *
 * `score` is the fraction of query terms present (0–1) — a rough relevance that
 * RRF ignores (it fuses by rank), but that keeps the RagHit shape meaningful for
 * keyword-only fallback rendering.
 */
export async function keywordSearchRagTable(
  table: RagTable,
  query: string,
  topK: number,
  opts?: { filter?: RagFilter },
): Promise<RagHit[]> {
  assertAllowedRagTable(table);
  assertColumnFiltersSupported(table, opts?.filter);
  const terms = tokenizeQuery(query);
  if (terms.length === 0) return []; // nothing significant to match on

  const limit = Math.min(Math.max(topK, 1), 10);
  const candidateLimit = Math.min(limit * 4, 40); // over-fetch the BEST rows, then refine in JS

  // OR the per-term ILIKE patterns. Terms are alphanumeric (tokenizeQuery strips
  // punctuation) and still passed as bound params — never interpolated.
  const patterns = terms.map((t) => sql`content ILIKE ${"%" + t + "%"}`);
  let whereOr = patterns[0]!;
  for (let i = 1; i < patterns.length; i++) whereOr = sql`${whereOr} OR ${patterns[i]!}`;

  const entryType = opts?.filter?.entry_type;
  const memoryType = opts?.filter?.memory_type;
  const project = opts?.filter?.project;
  // Leading space on every fragment: they concatenate directly with no
  // separator, so back-to-back fragments (e.g. memory_type + project both
  // set) would otherwise glue a bound param straight onto the next "AND"
  // (`$2AND project`) — invalid syntax Postgres reports as "trailing junk
  // after parameter". Caught live against real Postgres, not by the mocked
  // unit tests (see tests/unit/db/rag-search-filters.test.ts).
  const filterClause = sql`${entryType ? sql` AND metadata->>'entry_type' = ${entryType}` : sql``}${
    memoryType ? sql` AND memory_type = ${memoryType}` : sql``
  }${projectClause(project)}${liveRowsClause(table)}${visibilityClause(table, opts?.filter)}`;
  const isBrainMemories = table === "brain_memories";
  const extraCols = isBrainMemories ? sql`, memory_type, project, source, created_at` : sql``;

  // The SQL mirror of scoreByTerms: one CASE arm per term, summed. Ordering by
  // it makes the LIMIT keep the highest-overlap rows instead of arbitrary ones.
  const arms = terms.map((t) => sql`(CASE WHEN content ILIKE ${"%" + t + "%"} THEN 1 ELSE 0 END)`);
  let matchCount = arms[0]!;
  for (let i = 1; i < arms.length; i++) matchCount = sql`${matchCount} + ${arms[i]!}`;

  const rows = await db.execute(sql`
    SELECT content, metadata${extraCols}, ${matchCount} AS match_count
    FROM ${sql.identifier(RAG_SCHEMA)}.${sql.identifier(table)}
    WHERE (${whereOr})
    ${filterClause}
    ORDER BY match_count DESC, content
    LIMIT ${candidateLimit}
  `);

  const candidates = (
    rows as unknown as Array<{
      content: string;
      metadata: Record<string, unknown> | null;
      memory_type?: string;
      project?: string | null;
      source?: string | null;
      created_at?: Date | string | null;
    }>
  ).map((r) => ({
    content: r.content,
    metadata: r.metadata ?? {},
    ...(isBrainMemories
      ? { memory_type: r.memory_type, project: r.project, source: r.source, created_at: r.created_at }
      : {}),
  }));

  return rankByTerms(candidates, terms, (c) => c.content, limit).map((c) => ({
    content: c.content,
    metadata: c.metadata,
    score: Math.min(1, scoreByTerms(c.content, terms) / terms.length),
    ...(isBrainMemories
      ? { memory_type: c.memory_type, project: c.project, source: c.source, created_at: c.created_at }
      : {}),
  }));
}

/** Unified Brain Search Interface */
import { hybridRagSearch, HybridResult, RagStageError, errText } from "./rag-hybrid.js";
import { embedText } from "../lib/embed.js";

interface SearchBrainOptions {
  query: string;
  topK?: number;
  filters?: RagFilter;
  /** Defaults to "brain_memories" — the store brain:sync writes (ADR-038). */
  table?: RagTable;
}

/**
 * Standardized search contract (ADR-038).
 * Wraps hybridRagSearch, automatically managing embeddings and keywords.
 * All clients (FounderOS, MCP) should use this single entry point.
 */
export async function searchBrain(opts: SearchBrainOptions): Promise<HybridResult> {
  const topK = opts.topK ?? 5;
  const table = opts.table ?? "brain_memories";

  return hybridRagSearch(table, opts.query, topK, {
    // Embed and query are caught separately: the stage is what tells the reader
    // whether to restart Ollama or restart Postgres, so one try around both
    // reported every dead database as a dead embedder.
    vectorSearch: async (tbl, q, k) => {
      let queryEmbedding: number[];
      try {
        queryEmbedding = await embedText(q);
      } catch (err) {
        throw new RagStageError("embed", errText(err));
      }
      try {
        return await searchRagTable(tbl, queryEmbedding, k, { filter: opts.filters });
      } catch (err) {
        throw new RagStageError("query", errText(err));
      }
    },
    keywordSearch: async (tbl, q, k) => {
      return await keywordSearchRagTable(tbl, q, k, { filter: opts.filters });
    },
  });
}
