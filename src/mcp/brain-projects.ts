/**
 * The one list of brain project tags (T-22). Writes (remember / save_decision / save_bug) must carry a tag
 * from this list or an alias of one; reads (search_memory / recent_memories) widen a tag to itself plus its aliases,
 * so rows stored under an older spelling stay found. Old rows are never re-tagged: an alias is how they stay reachable.
 * Live values were read from brain.brain_memories on 2026-12-09 (read-only); every one is a tag or an alias here.
 * Routine project names (claude-routines/*.conf) and code repo names are aliases too, so a routine that tags a write
 * with its own --project name is never refused.
 * Pure: no I/O, unit-tested in tests/unit/mcp/brain-projects.test.ts.
 */

/** canonical tag -> older or sibling spellings that mean the same project. */
const PROJECT_TAGS: Readonly<Record<string, readonly string[]>> = {
  founderos: ["founderos-jobs"],
  "founderos-ui": [],
  "founderos-app": [],
  oplify: ["oplify-api", "oplify-app", "oplify-messaging-api", "oplify-messaging-app"],
  "linkedin-growth-engine": [],
  turicks: [],
  campaignos: [],
  jobhunt: [],
  "house-of-hulda": [],
  "agent-setup": ["claude-agent-setup"],
  "bachelor-house": ["bachelor-house-backend", "bachelor-house-client", "bachelor-house-design-pack", "bachelorhouse", "bh-client", "bh-morning"],
};

const CANONICAL_BY_SPELLING: ReadonlyMap<string, string> = new Map(
  Object.entries(PROJECT_TAGS).flatMap(([tag, aliases]) => [tag, ...aliases].map((s) => [s, tag] as const)),
);

export const VALID_PROJECT_TAGS: readonly string[] = Object.keys(PROJECT_TAGS);

function normalize(raw: string): string {
  return raw.trim().toLowerCase();
}

/** The canonical tag for a tag or an alias, or undefined when the spelling is not registered. */
export function canonicalProject(raw: string): string | undefined {
  return CANONICAL_BY_SPELLING.get(normalize(raw));
}

/** Write side: the canonical tag to store, or a refusal message that lists the valid tags. */
export function resolveWriteProject(raw: string): { ok: true; project: string } | { ok: false; message: string } {
  const project = canonicalProject(raw);
  if (project) return { ok: true, project };
  return {
    ok: false,
    message: `Unknown project tag "${raw.trim()}". Nothing was saved. Valid tags: ${VALID_PROJECT_TAGS.join(", ")}. Omit project to save untagged.`,
  };
}

/**
 * Read side: every spelling a row of this project may be stored under (canonical first). An unregistered tag
 * is searched as given, so a read never fails on a tag an old writer used.
 */
export function projectSpellings(raw: string): string[] {
  const tag = raw.trim();
  const canonical = canonicalProject(tag);
  if (!canonical) return [tag];
  return [canonical, ...(PROJECT_TAGS[canonical] ?? [])];
}
