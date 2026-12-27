/**
 * T-136: the funded-startups export against REAL Postgres. Skipped when DATABASE_URL is unreachable.
 * Run against a throwaway database with the repo's migrations applied:
 *   DATABASE_URL=postgresql://…/t136 ALLOW_NETWORK=1 \
 *     pnpm vitest run --config vitest.integration.config.ts tests/integration/funded-export-postgres.test.ts
 * Rows are filed under company names no other test uses and removed afterwards.
 */
import { afterAll, describe, expect, it } from "vitest";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import pg from "pg";
import { inArray } from "drizzle-orm";
import { closeDatabaseConnections, getDb } from "../../src/db/client.js";
import { fundedStartups } from "../../src/db/funded-startups-schema.js";
import { realFundedStore } from "../../src/db/funded-startups-queries.js";
import { exportFundedStartups, EXPORT_DIR, EXPORT_FILE } from "../../src/jobs/funded-export.js";

async function postgresReachable(): Promise<boolean> {
  const url = process.env["DATABASE_URL"];
  if (!url) return false;
  const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 3000 });
  try {
    await client.connect();
    await client.query("SELECT 1 FROM agents.funded_startups LIMIT 1");
    return true;
  } catch {
    return false;
  } finally {
    await client.end().catch(() => {}); // allow-failopen: a failed disconnect of the probe connection changes nothing
  }
}

const pgUp = await postgresReachable();
if (!pgUp) {
  // eslint-disable-next-line no-console
  console.warn("[funded-export-postgres] SKIP: Postgres unreachable at DATABASE_URL");
}

const NOW = new Date();
const ago = (days: number): Date => new Date(NOW.getTime() - days * 24 * 3_600_000);
const urls: string[] = [];
const mk = (company: string, verdict: "job_target" | "client_lead" | "skip", days: number, amount: string | null) => {
  const article_url = `https://t136.example/${company}`;
  urls.push(article_url);
  return { company, company_key: company.toLowerCase(), round: "seed", amount_millions: amount, currency: "EUR", country: "NL", what_it_does: `${company} makes things`, sector: "ai", announced_at: ago(days), article_url, article_title: company, source: "t136", verdict, reason: `${verdict} reason` };
};

afterAll(async () => {
  if (pgUp) {
    await getDb().delete(fundedStartups).where(inArray(fundedStartups.article_url, urls));
    await closeDatabaseConnections();
  }
});

describe.skipIf(!pgUp)("funded export against Postgres", () => {
  it("reads each verdict and an old row from the table and writes the ordered file", async () => {
    await getDb().insert(fundedStartups).values([
      mk("Zeta Robotics", "client_lead", 1, "12.000"),
      mk("Alpha Labs", "job_target", 3, "4.500"),
      mk("Beta Cloud", "job_target", 1, null),
      mk("Gamma Skip", "skip", 1, "1.000"),
      mk("Delta Ancient", "job_target", 45, "9.000"),
    ]);
    const root = await mkdtemp(join(tmpdir(), "t136-int-"));
    try {
      expect(await exportFundedStartups((since) => realFundedStore().rowsSince(since), NOW, root)).toBe(true);
      const path = join(root, EXPORT_DIR, EXPORT_FILE);
      const text = await readFile(path, "utf8");
      const file = JSON.parse(text) as { version: number; startups: Array<Record<string, unknown>> };
      const ours = file.startups.filter((s) => String(s["article_url"]).startsWith("https://t136.example/"));
      expect(ours.map((s) => s["company"])).toEqual(["Beta Cloud", "Alpha Labs", "Zeta Robotics"]);
      expect(ours.map((s) => s["amount_millions"])).toEqual([null, 4.5, 12]);
      expect(file.version).toBe(1);
      expect((await stat(path)).mode & 0o777).toBe(0o644);
      if (process.env["T136_DUMP"]) await writeFile(process.env["T136_DUMP"], text);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
