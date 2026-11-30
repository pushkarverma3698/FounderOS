/**
 * jobhunt MCP tools (T-27): flag gating, each tool against fixtures, and the no-send guarantee.
 */
import { describe, it, expect, vi } from "vitest";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { buildHubServer, hubTools } from "../../../src/mcp/hub-server.js";
import { JOBHUNT_TOOLS, callJobhuntTool, jobhuntToolsEnabled, type JobhuntDeps } from "../../../src/mcp/jobhunt-tools.js";
import type { JobApplication } from "../../../src/db/schema.js";

const ID = "11111111-1111-4111-8111-111111111111";
const row = (o: Partial<JobApplication> = {}): JobApplication =>
  ({ id: ID, profile_id: "pushkar-nl-tech", company: "Acme", title: "Engineer", url: "https://acme.example/jobs/1", brief_section: "do_today",
    applied_at: null, skipped_at: null, apply_lane: "auto", apply_lane_reason: null, ...o }) as JobApplication;

function deps(o: Partial<JobhuntDeps> = {}): JobhuntDeps {
  return {
    now: () => new Date("2026-11-30T10:00:00Z"),
    queue: async () => [row(), row({ id: "22222222-2222-4222-8222-222222222222", company: "Beta", apply_lane: "hand_off", apply_lane_reason: "workday" })],
    shortlist: async () => [row(), row({ company: "Zed" })],
    rowById: async (id) => (id === ID ? row() : null),
    pendingFor: async () => null,
    createApproval: vi.fn(async () => "appr-1"),
    ...o,
  };
}
const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content.map((c) => c.text).join("\n");
const isError = (r: unknown) => (r as { isError?: boolean }).isError === true;
const call = (n: string, a: Record<string, unknown>, d = deps()) => callJobhuntTool(n, a, d) as Promise<never>;

async function listed(scope: "all" | "brain", jobhunt?: boolean) {
  const server = buildHubServer({ scope, ...(jobhunt === undefined ? {} : { jobhunt }) });
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "t", version: "1" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

describe("jobhunt tools flag", () => {
  it("is off by default and in brain scope; on only with the flag in all scope", async () => {
    expect(jobhuntToolsEnabled("all", {})).toBe(false);
    expect(jobhuntToolsEnabled("all", { JOBHUNT_MCP_TOOLS: "1" })).toBe(true);
    expect(jobhuntToolsEnabled("brain", { JOBHUNT_MCP_TOOLS: "1" })).toBe(false);
    const names = JOBHUNT_TOOLS.map((t) => t.name);
    expect(hubTools("all", false).map((t) => t.name)).not.toContain(names[0]);
    expect(hubTools("all", true).map((t) => t.name)).toEqual(expect.arrayContaining(names));
    expect(hubTools("brain", true).map((t) => t.name)).not.toContain(names[0]);
  });

  it("lists the tools over MCP only when on, and refuses a call when off", async () => {
    const off = await listed("all", false);
    expect((await off.listTools()).tools.map((t) => t.name)).not.toContain("jobhunt_digest");
    const refused = await off.callTool({ name: "jobhunt_digest", arguments: {} });
    expect(isError(refused)).toBe(true);
    const on = await listed("all", true);
    expect((await on.listTools()).tools.map((t) => t.name)).toEqual(expect.arrayContaining(JOBHUNT_TOOLS.map((t) => t.name)));
    const brain = await listed("brain", true);
    expect((await brain.listTools()).tools.map((t) => t.name)).not.toContain("jobhunt_digest");
    expect(isError(await brain.callTool({ name: "jobhunt_digest", arguments: {} }))).toBe(true);
  });
});

describe("jobhunt tools", () => {
  it("returns null for another tool's name", async () => {
    expect(await callJobhuntTool("search_memory", {}, deps())).toBeNull();
  });

  it("digest counts the groups", async () => {
    const t = text(await call("jobhunt_digest", {}));
    expect(t).toContain("2 open role(s)");
    expect(t).toContain("Ready to send: 1");
    expect(t).toContain("Need you on the site: 1");
  });

  it("digest refuses an unknown profile instead of defaulting", async () => {
    const r = await call("jobhunt_digest", { profile: "nobody-here" });
    expect(isError(r)).toBe(true);
    expect(text(r)).toMatch(/Unknown profile/);
  });

  it("shortlist ranks and honours the limit", async () => {
    const t = text(await call("jobhunt_shortlist", { limit: 1 }));
    expect(t).toBe(`1. [do_today] Acme | Engineer | id ${ID} | https://acme.example/jobs/1`);
    expect(text(await call("jobhunt_shortlist", {}, deps({ shortlist: async () => [] })))).toBe("The shortlist is empty.");
  });

  it("hand-offs lists only roles waiting on him, with the reason", async () => {
    const t = text(await call("jobhunt_handoffs", {}));
    expect(t).toContain("Beta");
    expect(t).toContain("reason: workday");
    expect(t).not.toContain("Acme");
  });

  it("status reports state, lane and a pending approval; unknown id is an error", async () => {
    const t = text(await call("jobhunt_apply_status", { row_id: ID }, deps({ pendingFor: async () => ({ interrupt_id: "p-9" }) })));
    expect(t).toContain("state: open");
    expect(t).toContain("lane: auto, waiting: Ready to send");
    expect(t).toContain("pending (p-9)");
    expect(isError(await call("jobhunt_apply_status", { row_id: "99999999-9999-4999-8999-999999999999" }))).toBe(true);
    expect(isError(await call("jobhunt_apply_status", {}))).toBe(true);
  });

  it("prepare apply writes one pending approval row and says nothing was sent", async () => {
    const d = deps();
    const r = await call("jobhunt_prepare_apply", { row_id: ID }, d);
    expect(isError(r)).toBe(false);
    expect(text(r)).toContain("Nothing was opened, filled or sent");
    expect(d.createApproval).toHaveBeenCalledTimes(1);
    const arg = (d.createApproval as ReturnType<typeof vi.fn>).mock.calls[0]![0] as { thread_id: string; callback_data: string; expires_at: Date };
    expect(arg.thread_id).toBe(`jobhunt-apply:turicks:${ID}`);
    expect(JSON.parse(arg.callback_data)).toMatchObject({ kind: "jobhunt_apply", row_id: ID });
    expect(arg.expires_at.toISOString()).toBe("2026-12-01T10:00:00.000Z");
  });

  it("prepare apply is idempotent and refuses applied, skipped, no-URL and unknown rows", async () => {
    const dup = deps({ pendingFor: async () => ({ interrupt_id: "p-1" }) });
    expect(text(await call("jobhunt_prepare_apply", { row_id: ID }, dup))).toContain("Already waiting");
    expect(dup.createApproval).not.toHaveBeenCalled();
    for (const o of [{ applied_at: new Date() }, { skipped_at: new Date() }, { url: null }]) {
      const d = deps({ rowById: async () => row(o) });
      expect(isError(await call("jobhunt_prepare_apply", { row_id: ID }, d))).toBe(true);
      expect(d.createApproval).not.toHaveBeenCalled();
    }
    expect(isError(await call("jobhunt_prepare_apply", { row_id: "99999999-9999-4999-8999-999999999999" }))).toBe(true);
    expect(isError(await call("jobhunt_prepare_apply", { row_id: "'; drop" }))).toBe(true);
  });

  it("turns a db failure into a tool error", async () => {
    const r = await call("jobhunt_shortlist", {}, deps({ shortlist: async () => { throw new Error("db down"); } }));
    expect(isError(r)).toBe(true);
    expect(text(r)).toContain("db down");
  });
});
