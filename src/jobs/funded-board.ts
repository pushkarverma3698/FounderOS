/**
 * FounderOS - funded-startups board file for the FounderOS UI (T-143)
 * ===================================================================
 * `${FOUNDEROS_DATA_ROOT}/linkedin-growth/startups-board.json`: every stored startup of the last 90 days (skipped rows
 * too), newest first, with its id, outreach state and researched dossier (or null). The UI reads the file, so it needs
 * no token and no HTTP route. funded-startups.json (T-136) is a separate contract for the LinkedIn engine and is not
 * touched. Written every 10 minutes, and at once after the digest, the daily research and a Research or outreach tap, by the
 * same atomic write. Contact details are redacted from every dossier string; a link only loses an email. A failure is logged, never thrown.
 */

import { dataRoot } from "../core/data-root.js";
import { childLogger } from "../infra/logger.js";
import { realFundedStore } from "../db/funded-startups-queries.js";
import type { FundedStartupRow } from "../db/funded-startups-schema.js";
import { redactContacts } from "../tools/jobhunt/funded-research-fetch.js";
import { writeExportFile } from "./funded-export.js";

const log = childLogger({ module: "funded-board" });

export const BOARD_FILE = "startups-board.json";
export const BOARD_DAYS = 90;
export const BOARD_VERSION = 1;

export interface BoardStartup {
  id: string;
  company: string;
  round: string | null;
  amount_millions: number | null;
  currency: string | null;
  country: string | null;
  sector: string | null;
  what_it_does: string | null;
  verdict: "job_target" | "client_lead" | "skip";
  reason: string;
  announced_at: string;
  article_url: string;
  outreach_status: string | null;
  /** The stored Brief (T-135/T-140) with contact details removed; null until researched. */
  dossier: Record<string, unknown> | null;
}

export interface StartupsBoard {
  version: number;
  generated_at: string;
  startups: BoardStartup[];
}

const iso = (d: Date): string => d.toISOString().replace(/\.\d{3}Z$/, "Z");

const URL_ONLY = /^https?:\/\/\S+$/;
const URL_EMAIL = /[\w.+-]{1,64}(?:@|%40)[\w-]{1,63}(?:\.[\w-]{1,63}){1,4}/gi;
/** A link keeps its job id and `/@handle` path; an email after the host is cut out. */
const scrubUrl = (url: string): string => url.replace(/^(https?:\/\/[^/?#]*)(.*)$/i, (_, host: string, rest: string) => host + rest.replace(URL_EMAIL, ""));
/** Emails, phone numbers and "@" removed; line breaks stay, because the draft is pasted as it is. */
const scrubText = (text: string): string => redactContacts(text).replace(/[^\S\n]+/g, " ").replace(/ ?\n ?/g, "\n").trim();

/** Same shape, every string scrubbed. */
function scrub(value: unknown, key = ""): unknown {
  if (typeof value === "string") return key === "url" || key === "source" || URL_ONLY.test(value) ? scrubUrl(value) : scrubText(value);
  if (Array.isArray(value)) return value.map((v) => scrub(v, key));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, scrub(v, k)]));
  return value;
}

function dossierOf(research: unknown): Record<string, unknown> | null {
  return research && typeof research === "object" && !Array.isArray(research) ? (scrub(research) as Record<string, unknown>) : null;
}

/** Pure: the file's content. Rows older than 90 days are left out; skipped rows stay. */
export function buildBoard(rows: readonly FundedStartupRow[], now: Date): StartupsBoard {
  const since = now.getTime() - BOARD_DAYS * 24 * 3_600_000;
  const amount = (v: string | null): number | null => (v !== null && Number.isFinite(Number(v)) ? Number(v) : null);
  return {
    version: BOARD_VERSION,
    generated_at: iso(now),
    startups: rows.filter((r) => r.announced_at.getTime() >= since)
      .sort((a, b) => b.announced_at.getTime() - a.announced_at.getTime())
      .map((r) => ({
        id: r.id, company: r.company, round: r.round, amount_millions: amount(r.amount_millions), currency: r.currency, country: r.country, sector: r.sector,
        what_it_does: r.what_it_does, verdict: r.verdict, reason: r.reason, announced_at: iso(r.announced_at), article_url: r.article_url,
        outreach_status: r.outreach_status, dossier: dossierOf(r.research),
      })),
  };
}

/** Read the last 90 days and write the board. Never throws; returns whether the file was written. */
export async function exportBoard(rowsSince: (since: Date) => Promise<FundedStartupRow[]>, now: Date, root: string = dataRoot()): Promise<boolean> {
  try {
    const board = buildBoard(await rowsSince(new Date(now.getTime() - BOARD_DAYS * 24 * 3_600_000)), now);
    const path = await writeExportFile(root, board, BOARD_FILE);
    log.info({ path, startups: board.startups.length }, "Funded startups board written");
    return true;
  } catch (err) {
    log.error({ err: (err instanceof Error ? err.message : String(err)).slice(0, 200) }, "Funded startups board failed; nothing else is affected");
    return false;
  }
}

/** The 10-minute cron: also picks up Mini App marks and /startup lookups, which do not write the file themselves. */
export const runBoardExport = (): Promise<boolean> => exportBoard((since) => realFundedStore().rowsSince(since), new Date());
