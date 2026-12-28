import { describe, expect, it } from "vitest";
import { GROWTH_TOOLS, callGrowthTool, snapshotPath, type GrowthDeps } from "../../../src/mcp/growth-tools.js";
import { hubTools } from "../../../src/mcp/hub-server.js";
import type { FundedStartupRow } from "../../../src/db/funded-startups-schema.js";

const NOW = new Date("2026-12-27T12:00:00Z");
const snap = (generated_at: string) =>
  JSON.stringify({
    generated_at,
    funnel_7d: { dm: { sent: 12, replies: 3 }, note: "Hi Jane, loved your post", who: "Jane Doe" },
    funnel_30d: { dm: { sent: 40, replies: 9 } },
    checks: [{ name: "x" }],
  });
const deps = (raw: string | null): GrowthDeps => ({ now: () => NOW, readSnapshot: async () => raw, fundedSince: async () => [] });
const text = (r: { content: Array<{ text: string }> } | null) => r?.content[0]?.text ?? "";

describe("linkedin_funnel", () => {
  it("returns 7 and 30 day counts with the age", async () => {
    const r = await callGrowthTool("linkedin_funnel", {}, deps(snap("2026-12-27T06:00:00Z")));
    const t = text(r);
    expect(t).toContain("6 h old");
    expect(JSON.parse(t.slice(t.indexOf("{")))).toEqual({ funnel_7d: { dm: { sent: 12, replies: 3 } }, funnel_30d: { dm: { sent: 40, replies: 9 } } });
    expect(t).not.toMatch(/Jane|loved/);
    expect(t).not.toContain("stale");
  });
  it("says no snapshot yet only when there is none, and errors on a broken file", async () => {
    expect(text(await callGrowthTool("linkedin_funnel", {}, deps(null)))).toContain("no snapshot yet");
    for (const bad of ["{bad", '{"generated_at":"x"}', "null"]) {
      expect((await callGrowthTool("linkedin_funnel", {}, deps(bad)))?.isError).toBe(true);
    }
    const denied = await callGrowthTool("linkedin_funnel", {}, { ...deps(null), readSnapshot: async () => { throw new Error("EACCES"); } });
    expect(denied?.isError).toBe(true);
    expect(text(denied)).toContain("EACCES");
  });
  it("says stale past 48 h", async () => {
    const t = text(await callGrowthTool("linkedin_funnel", {}, deps(snap("2026-12-25T06:00:00Z"))));
    expect(t).toContain("stale");
    expect(t).toContain("54 h old");
  });
  it("reads the shared folder the export uses, unless LINKEDIN_SNAPSHOT_DIR moves it", () => {
    expect(snapshotPath({})).toBe("/opt/founderos-data/linkedin-growth/snapshot/latest.json");
    expect(snapshotPath({ LINKEDIN_SNAPSHOT_DIR: "/x" })).toBe("/x/latest.json");
  });
  it("drops keys that are text, and says when a window is missing", async () => {
    const raw = JSON.stringify({ generated_at: "2026-12-27T06:00:00Z", funnel_7d: { "Jane Doe: hi": 4, "Jane": { sent: 1 }, sent: 2 }, funnel_30d: {} });
    const t = text(await callGrowthTool("linkedin_funnel", {}, deps(raw)));
    expect(t).not.toContain("Jane");
    expect(JSON.parse(t.slice(t.indexOf("{")))).toEqual({ funnel_7d: { sent: 2 }, funnel_30d: "missing" });
  });
  it("ignores other tool names", async () => {
    expect(await callGrowthTool("nope", {}, deps(null))).toBeNull();
  });
});

const row = (company: string, verdict: FundedStartupRow["verdict"], day: string): FundedStartupRow => ({
  id: company, company, company_key: company.toLowerCase(), round: "seed", amount_millions: "4.500", currency: "EUR", country: "NL",
  what_it_does: "tools", sector: "ai", announced_at: new Date(`${day}T00:00:00Z`), article_url: `https://example.test/${company}`,
  article_title: "t", source: "s", verdict, reason: "because", first_seen_at: NOW, sent_at: null,
  research: null, research_started_at: null, researched_at: null, research_attempts: 0, research_last_attempt_at: null, outreach_status: null, outreach_at: null,
});
const ROWS = [row("Lead", "client_lead", "2026-12-26"), row("Old", "job_target", "2026-12-20"), row("New", "job_target", "2026-12-25"), row("No", "skip", "2026-12-26")];

describe("funded_startups_list", () => {
  const list = async (args: Record<string, unknown>) => {
    let since: Date | undefined;
    const r = await callGrowthTool("funded_startups_list", args, { ...deps(null), fundedSince: async (d) => { since = d; return ROWS; } });
    const t = text(r);
    return { r, t, since, items: r?.isError ? [] : (JSON.parse(t.slice(t.indexOf("["))) as Array<Record<string, unknown>>) };
  };
  it("returns job targets first, then newest, without skipped rows", async () => {
    const { items, since } = await list({});
    expect(items.map((i) => i["company"])).toEqual(["New", "Old", "Lead"]);
    expect(items[0]).toEqual({
      company: "New", amount_millions: 4.5, currency: "EUR", round: "seed", announced: "2026-12-25", country: "NL", sector: "ai",
      what_it_does: "tools", verdict: "job_target", reason: "because", link: "https://example.test/New",
    });
    expect(since?.toISOString()).toBe("2026-11-27T12:00:00.000Z");
  });
  it("filters by verdict, days and limit, and keeps numbers in range", async () => {
    expect((await list({ verdict: "client_lead" })).items.map((i) => i["company"])).toEqual(["Lead"]);
    expect((await list({ verdict: "skip" })).items.map((i) => i["company"])).toEqual(["No"]);
    const one = await list({ limit: 1, days: 7 });
    expect(one.items).toHaveLength(1);
    expect(one.t).toContain("3 funded startups in the last 7 days, showing 1");
    expect((await list({ limit: -5 })).items).toHaveLength(1);
    expect((await list({ days: 9999 })).t).toContain("last 365 days");
  });
  it("refuses an unknown verdict and reports a database failure", async () => {
    expect((await list({ verdict: "all" })).r?.isError).toBe(true);
    const down = await callGrowthTool("funded_startups_list", {}, { ...deps(null), fundedSince: async () => { throw new Error("db down"); } });
    expect(down?.isError).toBe(true);
  });
});

describe("hub scope", () => {
  it("is read-only, in scope all only", () => {
    expect(GROWTH_TOOLS.map((t) => t.name)).toEqual(["linkedin_funnel", "funded_startups_list"]);
    expect(hubTools("all").map((t) => t.name)).toContain("linkedin_funnel");
    expect(hubTools("brain").map((t) => t.name)).not.toContain("linkedin_funnel");
    expect(hubTools("brain").map((t) => t.name)).not.toContain("funded_startups_list");
  });
});

describe("funded_startups_list with a company (T-142)", () => {
  const BRIEF = { company: "Old", kind: "job", website: { text: "old.example", source: "https://old.example" }, builds: null, roles: [], need: null, contact: null, draft: "Hi there", researchedAt: "2026-12-26T00:00:00Z" };
  const ask = async (args: Record<string, unknown>, found: FundedStartupRow[]) => {
    let name = "";
    const r = await callGrowthTool("funded_startups_list", args, { ...deps(null), fundedByName: async (n) => { name = n; return found; } });
    return { r, name, t: text(r) };
  };
  it("returns the stored dossier, the outreach state and skipped rows, whatever the date", async () => {
    const stored = { ...row("Old", "skip", "2025-01-01"), research: BRIEF, outreach_status: "sent", outreach_at: new Date("2026-12-27T00:00:00Z") } as FundedStartupRow;
    const { r, name, t } = await ask({ company: " Old " }, [stored]);
    expect(r?.isError).toBeFalsy();
    expect(name).toBe("Old");
    const [item] = JSON.parse(t.slice(t.indexOf("["))) as Array<Record<string, unknown>>;
    expect(item).toMatchObject({ company: "Old", outreach: "sent", researched: true, verdict: "skip", dossier: [{ label: "Website", text: "old.example" }, { label: "Draft (job)", text: "Hi there" }] });
  });
  it("says so when nothing is stored, and has a null dossier before research", async () => {
    expect((await ask({ company: "Nope" }, [])).t).toContain('No stored funding round for "Nope"');
    const { t } = await ask({ company: "New" }, [row("New", "job_target", "2026-12-25")]);
    expect(JSON.parse(t.slice(t.indexOf("[")))[0].dossier).toBeNull();
  });
  it("documents the company argument", () => {
    expect(JSON.stringify(GROWTH_TOOLS[1]?.inputSchema)).toContain("company");
  });
});
