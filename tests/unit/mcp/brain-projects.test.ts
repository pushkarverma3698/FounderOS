/** T-22: one registry of brain project tags. Writes refuse unknown tags, reads widen a tag to its aliases. */
import { describe, it, expect, vi, beforeEach } from "vitest";
import { PgDialect } from "drizzle-orm/pg-core";
import { canonicalProject, projectSpellings, resolveWriteProject, VALID_PROJECT_TAGS } from "../../../src/mcp/brain-projects.js";

const searchBrain = vi.fn();
const ingest = vi.fn(async () => ({ id: "id-1" }));
const limit = vi.fn(async () => [] as unknown[]);
const where = vi.fn();
const chain = { from: vi.fn(), where, orderBy: vi.fn(), limit };
chain.from.mockReturnValue(chain);
where.mockReturnValue(chain);
chain.orderBy.mockReturnValue(chain);
vi.mock("../../../src/db/rag-search.js", () => ({ searchBrain: (...a: unknown[]) => searchBrain(...a) }));
vi.mock("../../../src/db/brain-ingest.js", () => ({ brainIngest: ingest }));
vi.mock("../../../src/db/client.js", () => ({ db: { select: () => chain } }));
const { callBrainTool } = await import("../../../src/mcp/brain-tools.js");

/** Every `project` value found in brain.brain_memories on 2026-12-09 (read-only SELECT on the VPS). */
const LIVE_VALUES = [
  "founderos", "oplify", "bachelor-house-backend", "linkedin-growth-engine", "founderos-ui", "turicks",
  "claude-agent-setup", "bachelor-house", "bachelor-house-client", "house-of-hulda", "agent-setup",
  "bachelor-house-design-pack", "bachelorhouse",
];

describe("brain project registry", () => {
  it("knows every live project value, as a tag or an alias", () => {
    for (const v of LIVE_VALUES) expect(canonicalProject(v), v).toBeDefined();
  });
  it("lists the agreed canonical tags", () => {
    for (const t of ["founderos", "oplify", "linkedin-growth-engine", "turicks", "campaignos", "agent-setup", "bachelor-house", "jobhunt"]) {
      expect(VALID_PROJECT_TAGS).toContain(t);
    }
  });
  it("accepts every routine project name and code repo name, so no routine write is refused", () => {
    const names = ["agent-setup", "bh-client", "bh-morning", "founderos-app", "founderos-jobs", "founderos-ui", "oplify-api", "oplify-app",
      "FounderOS", "claude-agent-setup", "oplify-messaging-api", "oplify-messaging-app", "bachelor-house-backend", "bachelor-house-client"];
    for (const n of names) expect(canonicalProject(n), n).toBeDefined();
    expect(canonicalProject("oplify-api")).toBe("oplify");
    expect(canonicalProject("founderos-jobs")).toBe("founderos");
  });
  it("maps the aliases to their canonical tag", () => {
    expect(canonicalProject("claude-agent-setup")).toBe("agent-setup");
    for (const a of ["bachelor-house-backend", "bachelor-house-client", "bachelor-house-design-pack"]) expect(canonicalProject(a)).toBe("bachelor-house");
  });
  it("expands a tag to itself plus its aliases, and an unknown tag to itself", () => {
    expect(projectSpellings("agent-setup")).toEqual(["agent-setup", "claude-agent-setup"]);
    expect(projectSpellings("claude-agent-setup")).toEqual(["agent-setup", "claude-agent-setup"]);
    expect(projectSpellings("bachelor-house")).toContain("bachelor-house-backend");
    expect(projectSpellings("something-old")).toEqual(["something-old"]);
    expect(projectSpellings("oplify")).toEqual(["oplify", "oplify-api", "oplify-app", "oplify-messaging-api", "oplify-messaging-app"]);
  });
  it("refuses an unknown write tag with the valid list; accepts case and padding", () => {
    const bad = resolveWriteProject("agentsetup");
    expect(bad.ok).toBe(false);
    if (!bad.ok) expect(bad.message).toContain(VALID_PROJECT_TAGS.join(", "));
    expect(resolveWriteProject("  Oplify ")).toEqual({ ok: true, project: "oplify" });
  });
});

describe("brain tools use the registry", () => {
  beforeEach(() => { searchBrain.mockReset(); ingest.mockClear(); where.mockClear(); });

  it.each(["remember", "save_decision", "save_bug"] as const)("%s refuses an unknown project and saves nothing", async (tool) => {
    const body = tool === "remember" ? { content: "c" } : tool === "save_decision" ? { decision: "d" } : { bug: "b" };
    const res = await callBrainTool(tool, { ...body, project: "no-such-project" });
    expect(res?.isError).toBe(true);
    expect(res?.content[0]?.text).toContain("Valid tags: founderos");
    expect(ingest).not.toHaveBeenCalled();
  });

  it("a write under an alias is stored under the canonical tag", async () => {
    const res = await callBrainTool("save_decision", { decision: "d", project: "claude-agent-setup" });
    expect(res?.isError).toBeUndefined();
    expect(ingest).toHaveBeenCalledWith(expect.objectContaining({ project: "agent-setup" }));
  });

  it("search_memory for agent-setup also asks for rows stored as claude-agent-setup", async () => {
    searchBrain.mockResolvedValue({ hits: [], mode: "hybrid" });
    await callBrainTool("search_memory", { query: "q", project: "agent-setup" });
    expect(searchBrain.mock.calls[0]![0].filters.project).toEqual(["agent-setup", "claude-agent-setup"]);
  });

  it("search_memory without a project sends no project filter", async () => {
    searchBrain.mockResolvedValue({ hits: [], mode: "hybrid" });
    await callBrainTool("search_memory", { query: "q" });
    expect(searchBrain.mock.calls[0]![0].filters).toBeUndefined();
  });

  it("recent_memories for agent-setup selects both spellings", async () => {
    await callBrainTool("recent_memories", { project: "agent-setup" });
    const q = new PgDialect().sqlToQuery(where.mock.calls[0]![0]);
    expect(q.params).toEqual(expect.arrayContaining(["agent-setup", "claude-agent-setup"]));
  });
});
