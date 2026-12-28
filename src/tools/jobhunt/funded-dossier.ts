/**
 * FounderOS - a funded startup as plain data for the Mini App and the hub (T-142)
 * ===============================================================================
 * Pure. The Telegram message for the same brief is `renderBrief` (funded-research-format.ts); this is the structured twin:
 * labelled lines whose links are checked, so a page can show them with textContent and an `a` whose href is already safe.
 */

import type { FundedStartupRow } from "../../db/funded-startups-schema.js";
import type { Brief } from "./funded-research.js";
import { FACT_LABELS } from "./funded-research-format.js";
import { sanitizeTelegramUrl } from "./telegram-format.js";

export interface DossierLine { readonly label: string; readonly text: string; readonly url?: string }

export interface StartupSummary {
  readonly id: string;
  readonly company: string;
  readonly round: string | null;
  readonly amount_millions: number | null;
  readonly currency: string | null;
  readonly country: string | null;
  readonly announced: string;
  readonly verdict: string;
  /** sent | skipped | replied, or null. */
  readonly outreach: string | null;
  readonly researched: boolean;
}

export function startupSummary(r: FundedStartupRow): StartupSummary {
  return {
    id: r.id, company: r.company, round: r.round, amount_millions: r.amount_millions === null ? null : Number(r.amount_millions), currency: r.currency,
    country: r.country, announced: r.announced_at.toISOString().slice(0, 10), verdict: r.verdict, outreach: r.outreach_status, researched: Boolean(r.research),
  };
}

export const safeLink = (url: string | null | undefined): string | undefined => sanitizeTelegramUrl(url) ?? undefined;

function line(label: string, text: string, url?: string | null): DossierLine {
  const safe = safeLink(url);
  return safe ? { label, text, url: safe } : { label, text };
}

/** The brief's facts in reading order. A field the research did not find is left out, not shown empty. */
export function dossierLines(b: Brief): DossierLine[] {
  const out: DossierLine[] = [];
  if (b.website) out.push(line(b.website.guessed ? "Website (found by name, check it)" : "Website", b.website.text, b.website.source));
  if (b.builds) out.push(line("Builds", b.builds.text, b.builds.source));
  for (const r of b.roles) out.push(line("Open role", r.title, r.url));
  if (b.need) out.push(line("Likely need", b.need.text, b.need.source));
  if (b.contact) out.push(line("Right person's role", b.contact.text, b.contact.source));
  for (const p of b.people ?? []) out.push(line("Person (link searches LinkedIn)", `${p.name}, ${p.role}`, p.search));
  for (const f of b.facts ?? []) out.push(line(FACT_LABELS[f.kind], f.text, f.source));
  for (const n of b.news ?? []) out.push(line("News", n.title, n.url));
  if (b.draft) out.push({ label: b.kind === "job" ? "Draft (job)" : "Draft (client work)", text: b.draft });
  return out;
}
