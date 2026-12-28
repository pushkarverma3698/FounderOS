/**
 * Mini App Startups page routes (T-142): GET /apply/api/startups, GET /apply/api/startups/<id>,
 * POST /apply/api/startups/<id>/<status>. handleHomeRoutes is driven with a fake request and response (no socket),
 * with fake store deps. Proves: sign-in is required, search and filter reach the store, the dossier comes back as
 * checked lines, and sent/skipped/replied change the row.
 */
import { createHmac } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import type { FundedStartupRow } from "../../../src/db/funded-startups-schema.js";

vi.mock("../../../src/infra/logger.js", () => ({
  logger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) },
  childLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock("../../../src/db/client.js", () => ({ getPgPool: () => ({ query: async () => ({ rows: [] }) }), getDb: () => ({}) }));

const { handleHomeRoutes } = await import("../../../src/gateway/apply-prepare-api.js");
const { homePageHeaders, renderHomePage } = await import("../../../src/gateway/apply-home.js");

const BOT = "123456:TEST-bot-token";
const NOW = Date.UTC(2026, 11, 28, 12, 0, 0);
const ID = "11111111-2222-4333-8444-555555555555";
const ENV = { APPLY_LINK_SECRET: "s3cret-for-tests-0123456789abcdef", APPLY_LINK_BASE_URL: "https://apply.example.test", JOBS_BOT_TOKEN: BOT, JOBHUNT_SENDER_PROFILES: "111=pushkar" };

function initData(userId: number, token = BOT): string {
  const fields: Record<string, string> = { auth_date: String(Math.floor(NOW / 1000) - 60), user: JSON.stringify({ id: userId, first_name: "T" }) };
  const check = Object.entries(fields).sort(([a], [b]) => (a < b ? -1 : 1)).map(([k, v]) => `${k}=${v}`).join("\n");
  const hash = createHmac("sha256", createHmac("sha256", "WebAppData").update(token).digest()).update(check).digest("hex");
  return new URLSearchParams({ ...fields, hash }).toString();
}

const BRIEF = {
  company: "Zentrio", kind: "job", website: { text: "zentrio.example", source: "https://zentrio.example" }, builds: { text: "Route planning", source: "javascript:alert(1)" },
  roles: [{ title: "Backend engineer", url: "https://zentrio.example/jobs/1" }], need: null, contact: { text: "Head of engineering", source: "https://zentrio.example/about" },
  draft: "Hi, I build route planners.", researchedAt: "2026-12-28T10:00:00Z", complete: true,
};
const row = (over: Partial<FundedStartupRow> = {}): FundedStartupRow => ({
  id: ID, company: "Zentrio", company_key: "zentrio", round: "seed", amount_millions: "4.500", currency: "EUR", country: "NL", what_it_does: "Route planning",
  sector: "software", announced_at: new Date("2026-12-20T00:00:00Z"), article_url: "https://news.example/zentrio", article_title: "Zentrio raises", source: "feed",
  verdict: "job_target", reason: "Hiring engineers", first_seen_at: new Date(NOW), sent_at: null, research: null, research_started_at: null, researched_at: null,
  research_attempts: 0, research_last_attempt_at: null, outreach_status: null, outreach_at: null, ...over,
}) as FundedStartupRow;

interface Fake { browse: ReturnType<typeof vi.fn>; getRow: (id: string) => Promise<FundedStartupRow | null>; setOutreach: ReturnType<typeof vi.fn> }

async function call(path: string, method = "GET", data: string | null = initData(111), startups: Fake = deps()): Promise<{ status: number; body: string }> {
  const out = { status: 0, body: "" };
  const req = { method, url: path, headers: data === null ? {} : { "x-telegram-init-data": data } } as unknown as IncomingMessage;
  const res = { writeHead: (s: number) => void (out.status = s), end: (b?: string) => void (out.body = b ?? "") } as unknown as ServerResponse;
  const parts = path.split("?")[0]!.slice("/apply/".length).split("/");
  await handleHomeRoutes(req, res, parts, { env: ENV, now: () => NOW, root: "/tmp/none" } as never, { startups } as never);
  return out;
}

function deps(rows: FundedStartupRow[] = [row()]): Fake {
  const browse = vi.fn(async (_q: string, _f: string, _n: number) => rows);
  const setOutreach = vi.fn(async (id: string, _s: string, _at: Date) => id === ID);
  return { browse, getRow: async (id: string) => rows.find((r) => r.id === id) ?? null, setOutreach } as unknown as Fake;
}

describe("GET /apply/api/startups", () => {
  it("lists startups with search and filter passed to the store", async () => {
    const d = deps();
    const r = await call("/apply/api/startups?q=zen&filter=sent", "GET", initData(111), d);
    expect(r.status).toBe(200);
    expect(d.browse).toHaveBeenCalledWith("zen", "sent", 50);
    expect(JSON.parse(r.body)).toEqual({ startups: [expect.objectContaining({ id: ID, company: "Zentrio", round: "seed", amount_millions: 4.5, announced: "2026-12-20", researched: false, outreach: null })] });
  });

  it("falls back to all for an unknown filter", async () => {
    const d = deps();
    await call("/apply/api/startups?filter=bogus", "GET", initData(111), d);
    expect(d.browse).toHaveBeenCalledWith("", "all", 50);
  });

  it("is a 404 without a valid sign-in, and a 405 for the wrong method", async () => {
    const d = deps();
    for (const data of [null, initData(111, "999:other"), initData(333), "garbage"]) expect((await call("/apply/api/startups", "GET", data, d)).status).toBe(404);
    expect((await call("/apply/api/startups", "POST", initData(111), d)).status).toBe(405);
    expect(d.browse).not.toHaveBeenCalled();
  });
});

describe("GET /apply/api/startups/<id>", () => {
  it("returns the dossier as lines and drops a link that is not http(s)", async () => {
    const d = deps([row({ research: BRIEF })]);
    const body = JSON.parse((await call(`/apply/api/startups/${ID}`, "GET", initData(111), d)).body);
    expect(body.startup.researched).toBe(true);
    expect(body.link).toBe("https://news.example/zentrio");
    expect(body.dossier).toEqual([
      { label: "Website", text: "zentrio.example", url: "https://zentrio.example/" },
      { label: "Builds", text: "Route planning" },
      { label: "Open role", text: "Backend engineer", url: "https://zentrio.example/jobs/1" },
      { label: "Right person's role", text: "Head of engineering", url: "https://zentrio.example/about" },
      { label: "Draft (job)", text: "Hi, I build route planners." },
    ]);
  });

  it("has a null dossier before research, a null link for a lookup row, and 404s a bad or unknown id", async () => {
    const d = deps([row({ article_url: "lookup:zentrio", verdict: "skip" })]);
    const body = JSON.parse((await call(`/apply/api/startups/${ID}`, "GET", initData(111), d)).body);
    expect(body.dossier).toBeNull();
    expect(body.link).toBeNull();
    expect((await call("/apply/api/startups/nope", "GET", initData(111), d)).status).toBe(404);
    expect((await call("/apply/api/startups/00000000-0000-4000-8000-000000000000", "GET", initData(111), d)).status).toBe(404);
  });
});

describe("POST /apply/api/startups/<id>/<status>", () => {
  it.each(["sent", "skipped", "replied"])("marks the row %s", async (status) => {
    const d = deps();
    const r = await call(`/apply/api/startups/${ID}/${status}`, "POST", initData(111), d);
    expect(r.status).toBe(200);
    expect(JSON.parse(r.body)).toEqual({ ok: true, outreach: status });
    expect(d.setOutreach).toHaveBeenCalledWith(ID, status, new Date(NOW));
  });

  it("404s an unknown status or row and writes nothing without sign-in", async () => {
    const d = deps();
    expect((await call(`/apply/api/startups/${ID}/deleted`, "POST", initData(111), d)).status).toBe(404);
    expect((await call("/apply/api/startups/00000000-0000-4000-8000-000000000000/sent", "POST", initData(111), d)).status).toBe(404);
    expect((await call(`/apply/api/startups/${ID}/sent`, "POST", null, d)).status).toBe(404);
    expect((await call(`/apply/api/startups/${ID}/sent`, "GET", initData(111), d)).status).toBe(405);
    expect(d.setOutreach).toHaveBeenCalledTimes(1);
  });
});

describe("Startups page shell", () => {
  it("has the tabs, search and filter, still no user data and no innerHTML", () => {
    const html = renderHomePage("abc");
    for (const id of ["tab-startups", "sq", "sf", "slist", "sdetail"]) expect(html).toContain(`id="${id}"`);
    for (const f of ["all", "new", "researched", "sent", "replied", "skipped"]) expect(html).toContain(`value="${f}"`);
    expect(html).not.toMatch(/innerHTML|onclick=/);
    expect(homePageHeaders("abc")["Content-Security-Policy"]).toContain("connect-src 'self'");
  });
});
