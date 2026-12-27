/**
 * Probe the IND recognised-sponsor register for free ATS boards
 * ================================================================
 * The free lane polls ~285 curated boards for nothing, forever. This script
 * grows that registry by checking whether each of the ~12,900 IND-recognised
 * sponsors runs a public board — if it does,
 * that company gets added and the free lane can poll it every 30 minutes from
 * then on, no further cost.
 *
 * MEASURED, not guessed (2026-08-20, n=200-280 samples per platform set):
 *   Greenhouse + Lever + Ashby  → 0.36% hit rate (~46 boards extrapolated)
 *   Recruitee                  → the dominant hit rate in that set — Dutch
 *                                 SMEs overwhelmingly do not run US-centric
 *                                 ATS platforms
 * T-100 (2026-12-14): now probes the bot-check-free platforms (Recruitee, Personio,
 * Teamtailor) and keeps a board only when the board's own employer name matches the
 * sponsor (T-79), appending to docs/strategy/data/free-ats-boards.csv as it goes.
 * BambooHR names no employer in its public JSON, so it is not probed.
 * Flags: --limit N, --offset N, --dry-run.
 *
 * STRICT SLUGS ONLY, no first-word fallback. An early version's fallback
 * matched `lever/blue` to "Blue Ocean Engineering B.V." — a wrong board is
 * worse than no board, because a screened posting under the wrong company
 * name is a confident wrong answer nothing downstream can detect.
 *
 * This is a LONG-RUNNING, rate-limited sweep against real third-party hosts —
 * minutes for a sample, hours for the full register. Run it in the
 * background, not inline in a chat session:
 *
 *   node --import tsx/esm scripts/probe-sponsor-boards.ts                 # full run
 *   node --import tsx/esm scripts/probe-sponsor-boards.ts --limit 50      # sample
 *   node --import tsx/esm scripts/probe-sponsor-boards.ts --dry-run       # no writes
 */

import { appendFileSync, readFileSync } from "node:fs";
import { registerPathFrom, parseSponsorCsv } from "../src/tools/jobhunt/sponsor-registry.js";
import { boardsPathFrom, getFreeBoards, parseBoardRegistry, type FreeAts } from "../src/tools/jobhunt/free-boards.js";
import { toBoardCsvRows } from "../src/tools/jobhunt/board-import.js";
import {
  PROBE_PLATFORMS,
  probeSponsorBoard,
  probeStats,
  sponsorSlugs,
  strictSlug,
  type ProbeHit,
} from "../src/tools/jobhunt/sponsor-board-probe.js";
import { mapWithConcurrencyLimit } from "../src/core/concurrency.js";

export { strictSlug };

const DEFAULT_CONCURRENCY = 10;
const PROGRESS_EVERY = 250;

function numArg(args: readonly string[], flag: string): number | undefined {
  const i = args.indexOf(flag);
  const v = i >= 0 ? Number(args[i + 1]) : undefined;
  return v !== undefined && Number.isFinite(v) ? v : undefined;
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const limit = numArg(args, "--limit");
  const offset = numArg(args, "--offset") ?? 0;
  const dryRun = args.includes("--dry-run");
  const only = args.indexOf("--platform") >= 0 ? args[args.indexOf("--platform") + 1]?.split(",") : undefined;
  const platforms: readonly FreeAts[] = only ? PROBE_PLATFORMS.filter((p) => only.includes(p)) : PROBE_PLATFORMS;

  const allNames = parseSponsorCsv(readFileSync(registerPathFrom(), "utf8"));
  if (allNames.length < 1000) {
    throw new Error(`Sponsor register parsed only ${allNames.length} names; refusing to probe a thin register.`);
  }
  const names = allNames.slice(offset, limit ? offset + limit : undefined);

  const known = new Set(getFreeBoards().map((b) => `${b.ats}:${b.token}`));
  const jobs: Array<{ name: string; slug: string; ats: FreeAts }> = [];
  const seen = new Set<string>();
  for (const name of names) {
    for (const slug of sponsorSlugs(name)) {
      for (const ats of platforms) {
        const key = `${ats}:${slug}`;
        if (known.has(key) || seen.has(`${key}|${name}`)) continue;
        seen.add(`${key}|${name}`);
        jobs.push({ name, slug, ats });
      }
    }
  }
  console.log(`Probing ${names.length} sponsors (offset ${offset}) on ${platforms.join("+")}: ${jobs.length} requests…`);

  const registryPath = boardsPathFrom();
  const hits: ProbeHit[] = [];
  let done = 0;
  const started = Date.now();
  await mapWithConcurrencyLimit(jobs, DEFAULT_CONCURRENCY, async (job) => {
    const hit = await probeSponsorBoard(job.name, job.slug, job.ats);
    done++;
    const key = hit ? `${hit.ats}:${hit.token}` : "";
    if (hit && !known.has(key)) {
      known.add(key);
      hits.push(hit);
      console.log(`  + ${hit.ats}/${hit.token} | ${hit.name} <- ${job.name}`);
      // Appended as found, so an interrupted run keeps what it has.
      if (!dryRun) appendFileSync(registryPath, `${toBoardCsvRows([{ ...hit, matchedSponsor: job.name }], "NL").join("\n")}\n`, "utf8");
    }
    if (done % PROGRESS_EVERY === 0) {
      const rate = done / Math.max((Date.now() - started) / 1000, 1);
      console.log(`  ... ${done}/${jobs.length}, ${hits.length} hits, ~${Math.round((jobs.length - done) / rate / 60)}min left`);
    }
    return null;
  });

  console.log(`\n${hits.length} board(s) found${dryRun ? " (--dry-run: nothing written)" : ""}`);
  for (const ats of platforms) console.log(`  ${ats}: ${hits.filter((h) => h.ats === ats).length}`);
  if (probeStats.throttled > 0) console.log(`  THROTTLED: ${probeStats.throttled} request(s) still got 429/503 after retries; the hit count is a floor`);
  if (!dryRun) console.log(`Registry now ${parseBoardRegistry(readFileSync(registryPath, "utf8")).length} boards`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
