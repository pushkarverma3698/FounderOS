/**
 * FounderOS — re-screen the Location gate of a Location-only flagged aggregator row (T-86).
 *
 * Himalayas and Arbeitnow strip the location, so the screen flags "never says where the work is".
 * The employer's own posting usually has it. Here the aggregator row is resolved to the employer
 * board job (the same resolver shadow apply uses), and only the Location gate is re-run on that
 * posting's structured location or, failing that, its text via inferCountry. No model, no new paid
 * call. A target country (NL, IN) turns the gate to pass; unknown, two countries or a foreign
 * country leave it flagged. Unknown asks, a wrong answer asserts.
 */

import { childLogger } from "../../infra/logger.js";
import { listFlaggedAggregatorRows, recordRescreenedGates } from "../../db/job-location-rescreen-queries.js";
import { boardOfUrl, type BoardFetchLike } from "./aggregator-board-match.js";
import { hasNoEmployerLink, isArbeitnowUrl } from "./aggregator-apply-url.js";
import { resolveAggregatorRow, type ResolveDeps } from "./aggregator-resolve.js";
import { countryFromLocation } from "./country.js";
import { inferCountry } from "./country-infer.js";
import { fetchBoard, type FreeCandidate } from "./free-ats-source.js";
import { getFreeBoards, registerDiscoveredBoard } from "./free-boards.js";
import { resolveEmployerApplyDetailed } from "./aggregator-apply-url.js";
import { parseGates } from "./gates.js";
import type { JobApplication } from "../../db/schema.js";
import type { JobSearchProfile } from "./profile-config.js";

const log = childLogger({ module: "location-rescreen" });

/** Rows resolved per pass: each costs a few public board fetches. */
export const RESCREEN_PER_RUN = 10;

export interface RescreenRow {
  readonly id: string;
  readonly company: string;
  readonly title: string;
  readonly url: string | null;
  readonly gate_json: string | null;
}

export interface RescreenDeps {
  readonly resolve: ResolveDeps;
  readonly persist?: (id: string, gateJson: string) => Promise<void>;
}

const isAggregator = (url: string | null): boolean => !!url && (isArbeitnowUrl(url) || hasNoEmployerLink(url));

/** True when the row sits on an aggregator and Location is the only gate that is not a pass. */
export function isLocationOnlyAggregator(row: Pick<RescreenRow, "url" | "gate_json">): boolean {
  if (!isAggregator(row.url)) return false;
  const { gates, legacy } = parseGates({ gate_json: row.gate_json });
  if (legacy) return false;
  const open = gates.filter((g) => g.status !== "pass");
  return open.length === 1 && open[0]?.gate === "Location" && open[0].status === "flag";
}

async function postingFor(url: string, company: string, seen: Map<string, FreeCandidate>, fetcher: BoardFetchLike): Promise<FreeCandidate | null> {
  const known = seen.get(url);
  if (known) return known;
  const board = boardOfUrl(url, company);
  if (!board) return null;
  const res = await fetcher(board);
  return (res.ok ? res.candidates ?? [] : []).find((c) => c.url === url) ?? null;
}

/** A location string whose parts name different countries or a non-target place ("Amsterdam or Berlin"): not a fact, so the row stays flagged. */
function mixedLocation(location: string, profile: JobSearchProfile): boolean {
  const countries = new Set(
    location.split(/[,;/|]|\s(?:or|and)\s/i).map((p) => p.trim()).filter(Boolean).map((p) => countryFromLocation(p, profile)).filter((c) => c !== "unknown"),
  );
  return countries.has("other") || countries.size > 1;
}

/** The row with its Location gate passed, or null when the employer posting does not settle it. */
export async function rescreenRow<R extends RescreenRow>(row: R, profile: JobSearchProfile, deps: RescreenDeps): Promise<R | null> {
  const seen = new Map<string, FreeCandidate>();
  const fetcher: BoardFetchLike = async (board) => {
    const res = await deps.resolve.fetchBoard(board);
    for (const c of res.candidates ?? []) seen.set(c.url, c);
    return res;
  };
  const resolution = await resolveAggregatorRow(row, { ...deps.resolve, fetchBoard: fetcher });
  if (!resolution.url) return null;
  const posting = await postingFor(resolution.url, row.company, seen, fetcher);
  if (!posting) return null;
  if (mixedLocation(posting.location, profile)) return null;
  const country = inferCountry({ title: posting.title, description: posting.description ?? "", location: posting.location, profile });
  if (country !== "NL" && country !== "IN") return null;
  const { gates } = parseGates({ gate_json: row.gate_json });
  const where = posting.location.trim() ? posting.location.trim() : `${country} (from the posting text)`;
  const next = gates.map((g) =>
    g.gate === "Location" ? { gate: "Location", status: "pass", evidence: `Employer posting places the role in ${where}.` } : g,
  );
  return { ...row, gate_json: JSON.stringify(next) };
}

/** Re-screen the Location-only aggregator rows among `rows`; returns those now passing. Never throws. */
export async function rescreenLocationOnly<R extends RescreenRow>(rows: readonly R[], profile: JobSearchProfile, deps: RescreenDeps): Promise<R[]> {
  const out: R[] = [];
  for (const row of rows.filter(isLocationOnlyAggregator).slice(0, RESCREEN_PER_RUN)) {
    try {
      const fixed = await rescreenRow(row, profile, deps);
      if (!fixed) continue;
      await deps.persist?.(row.id, fixed.gate_json ?? "");
      out.push(fixed);
    } catch (err) {
      // allow-failopen: one unreadable row stays flagged for the founder; it is retried next pass.
      log.warn({ rowId: row.id, err: (err as Error).message }, "Location re-screen failed for a row");
    }
  }
  return out;
}

export function realRescreenDeps(): RescreenDeps {
  return {
    resolve: { redirect: resolveEmployerApplyDetailed, boards: getFreeBoards, fetchBoard, register: registerDiscoveredBoard },
    persist: recordRescreenedGates,
  };
}

/** The shadow-apply dependency: flagged rows of this profile that the employer posting lets through. */
export async function rescreenForProfile(profile: JobSearchProfile, now: Date): Promise<JobApplication[]> {
  try {
    const rows = await listFlaggedAggregatorRows(profile.id, now);
    return await rescreenLocationOnly(rows, profile, realRescreenDeps());
  } catch (err) {
    // allow-failopen: a failed re-screen only leaves the flagged rows as they were.
    log.warn({ err: (err as Error).message }, "Location re-screen pass failed");
    return [];
  }
}
