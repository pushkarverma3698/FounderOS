/**
 * FounderOS - funded-startups export file (T-136)
 * ===============================================
 * After every digest run, write the last 30 days of funded startups to
 * `${FOUNDEROS_DATA_ROOT}/linkedin-growth/funded-startups.json` (same data root as board-health.json). The
 * LinkedIn engine on the Mac cannot reach Postgres, so it reads this file over ssh. The format is a contract:
 * keep the names and types. `amount_millions` is a JSON number or null; times are UTC ISO strings, seconds, `Z`.
 *
 * Written to a temp file in the same folder, then renamed over the target, so a reader never sees half a file.
 * Folder 755 and file 644 by chmod, because the service runs with umask 077 and the Mac user is not the owner.
 * An export failure is logged and never thrown: the digest is already sent and must not repeat.
 */

import { randomUUID } from "node:crypto";
import { chmod, mkdir, rename, unlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { dataRoot } from "../core/data-root.js";
import { childLogger } from "../infra/logger.js";
import type { FundedStartupRow } from "../db/funded-startups-schema.js";

const log = childLogger({ module: "funded-export" });

export const EXPORT_DIR = "linkedin-growth";
export const EXPORT_FILE = "funded-startups.json";
export const EXPORT_DAYS = 30;
export const EXPORT_VERSION = 1;

/** Job targets first, then client leads (AI and developer tools above plain software); newest first inside each. */
export function rankRows(rows: readonly FundedStartupRow[]): FundedStartupRow[] {
  const order = { job_target: 0, client_lead: 1, skip: 2 } as const;
  const sectorRank = (r: FundedStartupRow): number => (r.verdict === "client_lead" && r.sector === "software" ? 1 : 0);
  return [...rows].sort((a, b) => order[a.verdict] - order[b.verdict] || sectorRank(a) - sectorRank(b) || b.announced_at.getTime() - a.announced_at.getTime());
}

export interface ExportedStartup {
  company: string;
  round: string | null;
  amount_millions: number | null;
  currency: string | null;
  country: string | null;
  sector: string | null;
  what_it_does: string | null;
  verdict: "job_target" | "client_lead";
  reason: string;
  announced_at: string;
  article_url: string;
}

export interface FundedExport {
  version: number;
  generated_at: string;
  startups: ExportedStartup[];
}

const iso = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, "Z");

function amountOf(value: string | null): number | null {
  if (value === null) return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** Pure: the file's content for these rows. Skip rows and rows older than 30 days are left out. */
export function buildExport(rows: readonly FundedStartupRow[], now: Date): FundedExport {
  const since = now.getTime() - EXPORT_DAYS * 24 * 3_600_000;
  const kept = rows.filter((r) => r.verdict !== "skip" && r.announced_at.getTime() >= since);
  return {
    version: EXPORT_VERSION,
    generated_at: iso(now),
    startups: rankRows(kept).map((r) => ({
      company: r.company, round: r.round, amount_millions: amountOf(r.amount_millions), currency: r.currency, country: r.country,
      sector: r.sector, what_it_does: r.what_it_does, verdict: r.verdict as "job_target" | "client_lead", reason: r.reason,
      announced_at: iso(r.announced_at), article_url: r.article_url,
    })),
  };
}

/** Write the file atomically with fixed permissions. Throws on failure after removing its own temp file. */
export async function writeExportFile(root: string, content: unknown, file: string = EXPORT_FILE): Promise<string> {
  const dir = join(root, EXPORT_DIR);
  const target = join(dir, file);
  const temp = `${target}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(dir, { recursive: true });
  await chmod(dir, 0o755);
  try {
    await writeFile(temp, `${JSON.stringify(content, null, 2)}\n`, { encoding: "utf8", mode: 0o644 });
    await chmod(temp, 0o644);
    await rename(temp, target);
  } catch (err) {
    await unlink(temp).catch(() => undefined); // allow-failopen: best-effort cleanup of this write's own temp file; the real error is rethrown just below
    throw err;
  }
  return target;
}

/** Read the last 30 days from the store and write the file. Never throws; returns whether the file was written. */
export async function exportFundedStartups(rowsSince: (since: Date) => Promise<FundedStartupRow[]>, now: Date, root: string = dataRoot()): Promise<boolean> {
  try {
    const rows = await rowsSince(new Date(now.getTime() - EXPORT_DAYS * 24 * 3_600_000));
    const content = buildExport(rows, now);
    const path = await writeExportFile(root, content);
    log.info({ path, startups: content.startups.length }, "Funded startups exported");
    return true;
  } catch (err) {
    log.error({ err: (err instanceof Error ? err.message : String(err)).slice(0, 200) }, "Funded startups export failed; the digest is unaffected");
    return false;
  }
}
