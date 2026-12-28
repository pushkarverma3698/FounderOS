/**
 * Mini App Startups page: JSON routes (T-142)
 * ===========================================
 * Mounted from apply-prepare-api.ts after the Mini App sign-in, so every call here is a signed-in profile.
 *
 *   GET  /apply/api/startups?q=&filter=         {startups:[StartupSummary]}, newest first; filter is one of BROWSE_FILTERS
 *   GET  /apply/api/startups/<id>               {startup, what_it_does, reason, link, dossier:[{label,text,url?}]|null}
 *   POST /apply/api/startups/<id>/<status>      status sent | skipped | replied: stamps the row, {ok, outreach}
 *
 * Nothing is sent to a startup from here. An unknown or malformed id is a plain 404.
 */

import type { ServerResponse } from "node:http";
import { BROWSE_FILTERS, realBrowseStore, type BrowseFilter } from "../db/funded-browse-queries.js";
import { OUTREACH_STATUSES, realResearchStore, type OutreachStatus } from "../db/funded-research-queries.js";
import type { FundedStartupRow } from "../db/funded-startups-schema.js";
import { dossierLines, safeLink, startupSummary } from "../tools/jobhunt/funded-dossier.js";
import type { Brief } from "../tools/jobhunt/funded-research.js";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const MAX_ROWS = 50;
const MAX_QUERY = 80;

export interface StartupsApiDeps {
  readonly browse: (q: string, filter: BrowseFilter, limit: number) => Promise<FundedStartupRow[]>;
  readonly getRow: (id: string) => Promise<FundedStartupRow | null>;
  readonly setOutreach: (id: string, status: OutreachStatus, at: Date) => Promise<boolean>;
}

export function defaultStartupsApiDeps(): StartupsApiDeps {
  const browse = realBrowseStore();
  const research = realResearchStore();
  return { browse: (q, f, n) => browse.browse(q, f, n), getRow: (id) => research.getRow(id), setOutreach: (id, s, at) => research.setOutreach(id, s, at) };
}

function json(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
  res.end(JSON.stringify(body));
}

const notFound = (res: ServerResponse): void => json(res, 404, { error: "not found" });

/** The method each /startups path takes, or null when the shape is not ours. `parts` starts at "api". */
export function startupsMethod(parts: readonly string[]): "GET" | "POST" | null {
  return parts.length === 2 || parts.length === 3 ? "GET" : parts.length === 4 ? "POST" : null;
}

export async function handleStartupsRoute(
  res: ServerResponse, url: URL, parts: readonly string[], deps: StartupsApiDeps, now: Date,
): Promise<void> {
  const id = parts[2] ?? "";
  if (parts.length === 2) {
    const raw = url.searchParams.get("filter") ?? "all";
    const filter = BROWSE_FILTERS.find((f) => f === raw) ?? "all";
    const rows = await deps.browse((url.searchParams.get("q") ?? "").slice(0, MAX_QUERY), filter, MAX_ROWS);
    return json(res, 200, { startups: rows.map(startupSummary) });
  }
  if (!UUID.test(id)) return notFound(res);
  if (parts.length === 3) {
    const row = await deps.getRow(id);
    if (!row) return notFound(res);
    return json(res, 200, {
      startup: startupSummary(row), what_it_does: row.what_it_does, reason: row.reason, link: safeLink(row.article_url) ?? null,
      dossier: row.research ? dossierLines(row.research as Brief) : null,
    });
  }
  const status = OUTREACH_STATUSES.find((s) => s === parts[3]);
  if (!status) return notFound(res);
  if (!(await deps.setOutreach(id.toLowerCase(), status, now))) return notFound(res);
  json(res, 200, { ok: true, outreach: status });
}
