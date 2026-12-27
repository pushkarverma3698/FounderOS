/**
 * T-135: the research claim and storage against REAL Postgres. Skipped when DATABASE_URL is unreachable.
 *   DATABASE_URL=postgresql://…/t135 ALLOW_NETWORK=1 \
 *     pnpm vitest run --config vitest.integration.config.ts tests/integration/funded-research-postgres.test.ts
 * Needs drizzle/0052 and 0053 applied. Rows use a company name no other test uses and are removed afterwards.
 */
import { afterAll, describe, expect, it } from "vitest";
import pg from "pg";
import { eq } from "drizzle-orm";
import { closeDatabaseConnections, getDb } from "../../src/db/client.js";
import { fundedStartups } from "../../src/db/funded-startups-schema.js";
import { realResearchStore, RESEARCH_CLAIM_TTL_MS } from "../../src/db/funded-research-queries.js";

async function reachable(): Promise<boolean> {
  const url = process.env["DATABASE_URL"];
  if (!url) return false;
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try {
    await client.connect();
    await client.query("SELECT outreach_status FROM agents.funded_startups LIMIT 1");
    return true;
  } catch {
    return false; // allow-failopen: no database means the suite is skipped
  } finally {
    await client.end().catch(() => {}); // allow-failopen: a failed disconnect of the probe changes nothing
  }
}
const live = await reachable();
const COMPANY = "T135 Research Probe Co";

afterAll(async () => {
  if (live) await getDb().delete(fundedStartups).where(eq(fundedStartups.company, COMPANY));
  await closeDatabaseConnections();
});

describe.skipIf(!live)("funded research storage (real Postgres)", () => {
  it("20 simultaneous claims: exactly one wins; a stored brief survives release; a stale claim can be retaken; outreach is recorded", async () => {
    const store = realResearchStore();
    const [row] = await getDb().insert(fundedStartups).values({
      company: COMPANY, company_key: "t135researchprobeco", announced_at: new Date(), article_url: `https://a.example/${Date.now()}`, article_title: "t", source: "s", verdict: "job_target", reason: "r",
    }).returning();
    const id = row!.id;
    const now = new Date();
    const wins = (await Promise.all(Array.from({ length: 20 }, () => store.claim(id, now)))).filter(Boolean);
    expect(wins).toHaveLength(1);
    expect(await store.claim(id, new Date(now.getTime() + 60_000))).toBe(false);
    expect(await store.claim(id, new Date(now.getTime() + RESEARCH_CLAIM_TTL_MS + 1000))).toBe(true);
    await store.save(id, { company: COMPANY }, now);
    await store.release(id);
    expect((await store.getRow(id))?.research).toEqual({ company: COMPANY });
    expect(await store.claim(id, new Date(now.getTime() + 3 * RESEARCH_CLAIM_TTL_MS))).toBe(false);
    expect(await store.setOutreach(id, "replied", now)).toBe(true);
    expect((await store.getRow(id))?.outreach_status).toBe("replied");
    expect(await store.setOutreach("00000000-0000-4000-8000-000000000000", "sent", now)).toBe(false);
  });
});
