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
import { MAX_RESEARCH_ATTEMPTS, RETRY_GAP_MS, realResearchStore, RESEARCH_CLAIM_TTL_MS } from "../../src/db/funded-research-queries.js";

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
    const wins = (await Promise.all(Array.from({ length: 20 }, () => store.claim(id, now, "daily")))).filter(Boolean);
    expect(wins).toHaveLength(1);
    expect(await store.claim(id, new Date(now.getTime() + 60_000), "daily")).toBe(false);
    expect(await store.claim(id, new Date(now.getTime() + RESEARCH_CLAIM_TTL_MS + 1000), "daily")).toBe(true);
    await store.save(id, { company: COMPANY }, now);
    await store.release(id);
    expect((await store.getRow(id))?.research).toEqual({ company: COMPANY });
    expect(await store.claim(id, new Date(now.getTime() + 3 * RESEARCH_CLAIM_TTL_MS), "daily")).toBe(false);
    expect(await store.setOutreach(id, "replied", now)).toBe(true);
    expect((await store.getRow(id))?.outreach_status).toBe("replied");
    expect(await store.setOutreach("00000000-0000-4000-8000-000000000000", "sent", now)).toBe(false);
  });

  it("counts attempts, and retryCandidates honours the gap, the cap, the 7-day window and the stored brief", async () => {
    const store = realResearchStore();
    const now = new Date();
    const make = async (n: number, sentAgoMs: number) => (await getDb().insert(fundedStartups).values({
      company: COMPANY, company_key: "t135researchprobeco", announced_at: now, article_url: `https://a.example/retry-${n}-${Date.now()}`, article_title: "t", source: "s", verdict: "job_target", reason: "r", sent_at: new Date(now.getTime() - sentAgoMs),
    }).returning())[0]!.id;
    const day = 24 * 3_600_000;
    const old = await make(1, day);
    const fresh = await make(2, day);
    const capped = await make(3, day);
    const stale = await make(4, 9 * day);
    const never = await make(5, day);
    const gone = new Date(now.getTime() - RETRY_GAP_MS - 60_000);
    for (const id of [old, capped, stale]) { await store.claim(id, gone, "daily"); await store.release(id); }
    await store.claim(fresh, now, "daily"); await store.release(fresh);
    for (let i = 1; i < MAX_RESEARCH_ATTEMPTS; i += 1) { await store.claim(capped, new Date(gone.getTime() + i), "daily"); await store.release(capped); }
    expect((await store.getRow(capped))?.research_attempts).toBe(MAX_RESEARCH_ATTEMPTS);
    const ids = await store.retryCandidates(now, 10);
    expect(ids).toContain(old);
    expect(ids).not.toContain(fresh); // tried a moment ago
    expect(ids).not.toContain(capped); // out of attempts
    expect(ids).not.toContain(stale); // sent more than 7 days ago
    expect(ids).not.toContain(never); // never attempted: today's digest handles it
    await store.save(old, { complete: true }, now);
    expect(await store.retryCandidates(now, 10)).not.toContain(old);
  });

  it("a tap spends no attempt but starts the retry gap; activeSince finds this week's tap on an old round", async () => {
    const store = realResearchStore();
    const now = new Date();
    const day = 24 * 3_600_000;
    const make = async (n: number) => (await getDb().insert(fundedStartups).values({
      company: COMPANY, company_key: "t135researchprobeco", announced_at: new Date(now.getTime() - 15 * day), article_url: `https://a.example/tap-${n}-${Date.now()}`, article_title: "t", source: "s", verdict: "job_target", reason: "r", sent_at: new Date(now.getTime() - day),
    }).returning())[0]!.id;
    const tapped = await make(1);
    const quiet = await make(2);
    expect(await store.claim(tapped, new Date(now.getTime() - RETRY_GAP_MS - 60_000), "tap")).toBe(true);
    await store.release(tapped);
    expect((await store.getRow(tapped))?.research_attempts).toBe(0);
    expect(await store.retryCandidates(now, 10)).toContain(tapped);
    await store.setOutreach(tapped, "replied", now);
    const active = (await store.activeSince(new Date(now.getTime() - 7 * day))).map((r) => r.id);
    expect(active).toContain(tapped);
    expect(active).not.toContain(quiet);
  });
});
