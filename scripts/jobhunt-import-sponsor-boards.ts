/**
 * Import job boards from published ATS corpora
 * =============================================
 * Grows the free lane's board registry by JOINING a list of real employers to
 * open-source company→token mappings, instead of guessing slugs and probing
 * four ATS domains with them (`scripts/probe-sponsor-boards.ts`, superseded).
 *
 * TWO employer lists, one join, one verification path:
 *
 *   default        the IND recognised-sponsor register (12.9k legal entities)
 *   --employers    docs/strategy/data/nl-finance-employers.csv (curated brands)
 *
 * The second exists because the first cannot see Dutch finance. Measured
 * 2026-09-07: of 4,511 postings sampled across 120 registered boards, 177 were
 * located in the Netherlands at all and Tashi Goyal's FP&A/audit/KYC classifier
 * matched 73 — five of them in-market. The registry is overwhelmingly tech
 * companies on Greenhouse/Lever/Ashby, and a tech company in NL posts roughly one
 * junior finance role per fifty engineering ones. The employers who DO hire FP&A
 * and KYC at 0-4 years are registered under names the register writes and no board
 * ever does — `Coöperatieve Rabobank U.A.` versus a Workday corpus row reading
 * `Rabobank`; `Deloitte Accountants` versus `Deloitte Netherlands`. Both of those
 * boards were sitting unmatched in a corpus this script already downloads.
 *
 * MEASURED 2026-08-20, live, against the 12,883-row register:
 *   probing gh/lever/ashby   → 0.36% hit rate, ~46 boards, never reached prod
 *   joining the same corpora → 202 boards on those same three platforms
 *   with Recruitee           → 318 candidates, 311 live when polled (97.8%)
 *   those 311 boards carried 10,361 live postings, 3,204 engineering-titled
 *
 * The join key is deliberately loose (see `boardMatchKey`), and that is only safe
 * because the `name` column written here is the ATS CORPUS's company name, never
 * the IND registered one. `free-ats-mappers.ts` screens postings under that name,
 * so writing the registered name would manufacture a `sponsor` verdict for every
 * posting on the board. Sponsorship stays a per-posting decision made downstream.
 *
 * Every candidate is VERIFIED LIVE before it is written. A token that 404s is
 * reported by name and dropped — a registry full of dead tokens degrades into the
 * same ambiguity the whole lane is built to avoid, where a broken poller and a
 * quiet market read identically.
 *
 *   pnpm jobhunt:import-boards --dry-run
 *   pnpm jobhunt:import-boards
 *   pnpm jobhunt:import-boards --employers --dry-run
 *   pnpm jobhunt:import-boards --employers
 *
 * `--env-file=.env` is required (it is baked into the pnpm script) only because
 * verification reuses `fetchBoard`, which pulls in the logger and therefore the
 * Zod env schema. Nothing here touches the database or Telegram.
 *
 * Re-running IS the monthly refresh: it re-reads the register, re-joins, re-verifies
 * and appends only what is new. Tokens that have since died are reported, never
 * auto-removed — a transient outage must not silently shrink the registry.
 */

import { readFileSync, appendFileSync, existsSync } from "node:fs";
import { resolve } from "node:path";

import {
  boardMatchKey,
  joinEmployerBoards,
  joinSponsorBoards,
  parseEmployerList,
  stripSiteSuffix,
  toBoardCsvRows,
  type AtsCorpusRow,
  type CandidateBoard,
} from "../src/tools/jobhunt/board-import.js";
import {
  boardsPathFrom,
  parseBoardRegistry,
  FREE_ATS_PLATFORMS,
  type BoardMarket,
  type FreeAts,
  type FreeBoard,
} from "../src/tools/jobhunt/free-boards.js";
import {
  AUTO_IMPORT_PLATFORMS,
  fetchCorpus,
  hiresInNetherlands,
  NL_FINANCE_EMPLOYERS_PATH,
  verifyLive,
} from "../src/tools/jobhunt/board-import-run.js";
import {
  parseSponsorCsv,
  registerPathFrom,
  REPO_ROOT,
} from "../src/tools/jobhunt/sponsor-registry.js";
import {
  SPONSOR_PROBE_CONCURRENCY,
  SPONSOR_PROBE_STAGGER_MS,
  buildSponsorProbeJobs,
  keepNlHits,
  probeStats,
  runSponsorProbe,
} from "../src/tools/jobhunt/sponsor-board-probe.js";

const PROBE_PROGRESS_EVERY = 250;

const IN_TECH_EMPLOYERS_PATH = resolve(
  REPO_ROOT,
  "docs/strategy/data/in-tech-employers.csv",
);
const DE_TECH_EMPLOYERS_PATH = resolve(
  REPO_ROOT,
  "docs/strategy/data/de-tech-employers.csv",
);
const UK_SPONSOR_REGISTER_PATH = resolve(
  REPO_ROOT,
  "docs/strategy/data/uk-sponsors-work.csv",
);
const UK_FALLBACK_PATH = "/tmp/uk-sponsors-work.csv";

/**
 * Load whichever employer list this run joins against, and say how big it is.
 *
 * Both branches refuse an empty list for the same reason: joining against nothing
 * imports nothing and reads, from the far end, exactly like a market with no
 * employers left to add.
 */
interface JoinSource {
  readonly describe: string;
  readonly market: BoardMarket;
  readonly isEmployerMode: boolean;
  readonly join: (
    existing: readonly FreeBoard[],
    corpora: ReadonlyMap<FreeAts, readonly AtsCorpusRow[]>,
  ) => CandidateBoard[];
  /**
   * The names worth reporting as UNMATCHED afterwards. Populated for the curated
   * list only: hand-written brands that found no board is the single most
   * useful thing this run can tell whoever maintains that file, while 12.9k
   * unmatched legal entities is the register's normal state and says nothing.
   */
  readonly reportUnmatched: readonly string[];
}

function loadJoin(args: readonly string[]): JoinSource {
  if (args.includes("--in-tech")) {
    const brands = parseEmployerList(readFileSync(IN_TECH_EMPLOYERS_PATH, "utf8"));
    if (brands.length === 0) {
      throw new Error(`The employer list at ${IN_TECH_EMPLOYERS_PATH} parsed to zero entries.`);
    }
    return {
      describe: `Employers: ${brands.length} curated Indian tech employers (${IN_TECH_EMPLOYERS_PATH})`,
      market: "IN",
      isEmployerMode: true,
      join: (existing, corpora) => joinEmployerBoards(brands, corpora, existing),
      reportUnmatched: brands.map((b) => b.name),
    };
  }

  if (args.includes("--de-tech")) {
    const brands = parseEmployerList(readFileSync(DE_TECH_EMPLOYERS_PATH, "utf8"));
    if (brands.length === 0) {
      throw new Error(`The employer list at ${DE_TECH_EMPLOYERS_PATH} parsed to zero entries.`);
    }
    return {
      describe: `Employers: ${brands.length} curated German tech employers (${DE_TECH_EMPLOYERS_PATH})`,
      market: "DE",
      isEmployerMode: true,
      join: (existing, corpora) => joinEmployerBoards(brands, corpora, existing),
      reportUnmatched: brands.map((b) => b.name),
    };
  }

  if (args.includes("--uk")) {
    const filePath = existsSync(UK_SPONSOR_REGISTER_PATH)
      ? UK_SPONSOR_REGISTER_PATH
      : UK_FALLBACK_PATH;
    if (!existsSync(filePath)) {
      throw new Error(
        `UK sponsor register not found at ${filePath}. ` +
          `Download it with: curl -sL "https://assets.publishing.service.gov.uk/media/6a9ea0529a177a1decf97ed8/SP_-_Worker_and_Temporary_Worker_Web_Register_-_2026-09-07.csv" -o ${UK_FALLBACK_PATH}`,
      );
    }
    const sponsors = parseSponsorCsv(readFileSync(filePath, "utf8"));
    if (sponsors.length === 0) {
      throw new Error(`The UK sponsor register at ${filePath} parsed to zero entries.`);
    }
    return {
      describe: `Register: ${sponsors.length} UK Home Office licensed sponsors (${filePath})`,
      market: "UK",
      isEmployerMode: false,
      join: (existing, corpora) => joinSponsorBoards(sponsors, corpora, existing),
      reportUnmatched: [],
    };
  }

  const employersPathIndex = args.indexOf("--employers-path");
  if (employersPathIndex !== -1 && args[employersPathIndex + 1]) {
    const filePath = resolve(process.cwd(), args[employersPathIndex + 1]!);
    const brands = parseEmployerList(readFileSync(filePath, "utf8"));
    if (brands.length === 0) {
      throw new Error(`The employer list at ${filePath} parsed to zero entries.`);
    }
    const marketIndex = args.indexOf("--market");
    const market = (marketIndex !== -1 ? args[marketIndex + 1] : "NL") as BoardMarket;
    return {
      describe: `Employers: ${brands.length} brands (${filePath})`,
      market,
      isEmployerMode: true,
      join: (existing, corpora) => joinEmployerBoards(brands, corpora, existing),
      reportUnmatched: brands.map((b) => b.name),
    };
  }

  if (args.includes("--employers")) {
    const brands = parseEmployerList(readFileSync(NL_FINANCE_EMPLOYERS_PATH, "utf8"));
    if (brands.length === 0) {
      throw new Error(
        `The employer list at ${NL_FINANCE_EMPLOYERS_PATH} parsed to zero entries. ` +
          `Joining against an empty list would import nothing and look like a covered market.`,
      );
    }
    return {
      describe: `Employers: ${brands.length} curated NL finance brands (${NL_FINANCE_EMPLOYERS_PATH})`,
      market: "NL",
      isEmployerMode: true,
      join: (existing, corpora) => joinEmployerBoards(brands, corpora, existing),
      reportUnmatched: brands.map((b) => b.name),
    };
  }

  const registerPath = registerPathFrom();
  const sponsors = parseSponsorCsv(readFileSync(registerPath, "utf8"));
  if (sponsors.length === 0) {
    throw new Error(
      `The sponsor register at ${registerPath} parsed to zero entries. ` +
        `Joining against an empty register would import nothing and look like an empty market.`,
    );
  }
  return {
    describe: `Register: ${sponsors.length} recognised sponsors (${registerPath})`,
    market: "NL",
    isEmployerMode: false,
    join: (existing, corpora) => joinSponsorBoards(sponsors, corpora, existing),
    reportUnmatched: [],
  };
}

/**
 * Say what happened to every brand that produced no NEW candidate — and split
 * the two reasons apart, because they ask for opposite work.
 *
 * `already polled` means the list is doing its job and the registry got there
 * first; nothing to do. `NO CORPUS ROW` means the employer is unreachable by this
 * mechanism at all — it is on an ATS whose company→token corpus we do not
 * download (SuccessFactors, Taleo, a bespoke careers site), and no amount of
 * editing this list will find it. Collapsing the two into one "unmatched" count
 * is how a wall gets mistaken for a typo: the founder's rule is that a label
 * nobody defined is not information.
 *
 * Printed IN FULL. A truncated list sorted by collection order reports the least
 * interesting entries by construction.
 */
function reportBrandCoverage(
  brands: readonly string[],
  candidates: readonly CandidateBoard[],
  corpora: ReadonlyMap<FreeAts, readonly AtsCorpusRow[]>,
): void {
  const corpusKeys = new Set<string>();
  for (const rows of corpora.values()) {
    for (const row of rows) corpusKeys.add(boardMatchKey(stripSiteSuffix(row.name)));
  }

  const matched = new Set(candidates.map((c) => c.matchedSponsor));
  const rest = brands.filter((name) => !matched.has(name));
  const absent = rest.filter((name) => !corpusKeys.has(boardMatchKey(name)));
  const covered = rest.filter((name) => corpusKeys.has(boardMatchKey(name)));

  console.log(
    `\nBrand coverage: ${matched.size} produced a new candidate · ` +
      `${covered.length} already polled · ${absent.length} have NO CORPUS ROW`,
  );
  console.log(`\n  No corpus row on any of the ${corpora.size} platforms — unreachable without a new adapter:`);
  for (const name of absent) console.log(`    ${name}`);
  console.log(`\n  Already in the registry:`);
  for (const name of covered) console.log(`    ${name}`);
}

async function runProbeSponsors(args: readonly string[], dryRun: boolean): Promise<void> {
  const numArg = (flag: string): number | undefined => {
    const i = args.indexOf(flag);
    const v = i >= 0 ? Number(args[i + 1]) : undefined;
    return v !== undefined && Number.isFinite(v) ? v : undefined;
  };
  const offset = numArg("--offset") ?? 0;
  const limit = numArg("--limit");
  const concurrency = numArg("--concurrency") ?? SPONSOR_PROBE_CONCURRENCY;
  const staggerMs = numArg("--stagger-ms") ?? SPONSOR_PROBE_STAGGER_MS;
  const allSponsors = parseSponsorCsv(readFileSync(registerPathFrom(), "utf8"));
  if (allSponsors.length === 0) throw new Error("The IND sponsor register parsed to zero entries.");
  const sponsors = allSponsors.slice(offset, limit ? offset + limit : undefined);
  const registryPath = boardsPathFrom();
  const existing = parseBoardRegistry(readFileSync(registryPath, "utf8"));
  const beforeNl = existing.filter((b) => b.ats === "bamboohr" && b.markets.includes("NL")).length;
  // T-100 rebuild (2026-12-29): BambooHR only; Personio and Teamtailor belong to T-108.
  const jobs = buildSponsorProbeJobs(sponsors, existing, ["bamboohr"]);
  console.log(`Probing ${sponsors.length} sponsors (offset ${offset}) on bamboohr: ${jobs.length} requests (concurrency ${concurrency}, stagger ${staggerMs}ms)…`);
  const started = Date.now();
  const found = await runSponsorProbe(jobs, existing, {
    concurrency,
    staggerMs,
    onHit: (hit, job) => {
      console.log(`  ? ${hit.ats}/${hit.token} | ${hit.name} <- ${job.name} (name match; Dutch vacancy not yet checked)`);
    },
    onProgress: (done, total, hitCount) => {
      if (done % PROBE_PROGRESS_EVERY === 0) {
        const rate = done / Math.max((Date.now() - started) / 1000, 1);
        console.log(`  ... ${done}/${total}, ${hitCount} hits, ~${Math.round((total - done) / rate / 60)}min left`);
      }
    },
  });
  // A name match is not a country (ITEC B.V. is Nijmegen, itec.bamboohr.com is Florida): keep only boards with a Dutch vacancy now.
  const { kept, dropped } = await keepNlHits(found, (c) => verifyLive(c, "NL"));
  for (const v of dropped) console.log(`  skip ${v.board.ats}/${v.board.token} (${v.board.name}) — ${v.live ? `0 of ${v.postings} in NL` : v.error}`);
  for (const v of kept) console.log(`  keep ${v.board.ats}/${v.board.token} (${v.board.name}) — ${v.nlPostings} of ${v.postings} in NL`);
  if (!dryRun && kept.length > 0) {
    appendFileSync(registryPath, `${toBoardCsvRows(kept.map((v) => v.board), "NL").join("\n")}\n`, "utf8");
  }
  console.log(`\n${found.length} name match(es), ${kept.length} with a Dutch vacancy${dryRun ? " (--dry-run: nothing written)" : ""}; bamboohr NL boards: ${beforeNl} -> ${beforeNl + (dryRun ? 0 : kept.length)}`);
  if (probeStats.throttled > 0) console.log(`  THROTTLED: ${probeStats.throttled} request(s) still got 429/503 after retries; the hit count is a floor`);
}

async function main(): Promise<void> {
  const dryRun = process.argv.includes("--dry-run");
  const args = process.argv.slice(2);
  if (args.includes("--probe-sponsors")) return runProbeSponsors(args, dryRun);

  const source = loadJoin(args);
  console.log(source.describe);

  const registryPath = boardsPathFrom();
  const existing = parseBoardRegistry(readFileSync(registryPath, "utf8"));
  console.log(`Registry: ${existing.length} boards already polled (${registryPath})\n`);

  console.log("Fetching upstream ATS corpora:");
  const corpora = new Map<FreeAts, readonly AtsCorpusRow[]>();
  // --no-workday: Workday answers the VPS 429 most of the time, so its candidates cannot be verified there (T-149).
  for (const ats of args.includes("--no-workday") ? AUTO_IMPORT_PLATFORMS : FREE_ATS_PLATFORMS) {
    const rows = await fetchCorpus(ats);
    console.log(`  ${ats.padEnd(12)} ${String(rows.length).padStart(5)} companies`);
    corpora.set(ats, rows);
  }

  const candidates = source.join(existing, corpora);
  console.log(`\nJoin: ${candidates.length} new candidate boards`);
  for (const ats of FREE_ATS_PLATFORMS) {
    const n = candidates.filter((c) => c.ats === ats).length;
    if (n > 0) console.log(`  ${ats.padEnd(12)} ${String(n).padStart(4)}`);
  }
  for (const c of candidates) {
    console.log(`    ${c.ats}/${c.token}  (${c.name})  ← ${c.matchedSponsor}`);
  }

  if (source.reportUnmatched.length > 0) {
    reportBrandCoverage(source.reportUnmatched, candidates, corpora);
  }

  if (candidates.length === 0) {
    console.log("\nNothing new to import. The registry already covers every joinable sponsor.");
    return;
  }

  console.log(`\nVerifying all ${candidates.length} live …`);
  const verified = await verifyLive(candidates, source.market);
  const dead = verified.filter((v) => !v.live);

  console.log(`  live: ${verified.length - dead.length}   dead: ${dead.length}`);
  for (const d of dead) {
    console.log(`    dead  ${d.board.ats}/${d.board.token}  (${d.board.name}) — ${d.error}`);
  }

  // A name match is not a country (`Deloitte` is also Deloitte Australia), so an NL import keeps only the boards that
  // list a Dutch vacancy now. Skips are printed by name and are not permanent: the weekly cron re-checks them.
  const isNl = source.market === "NL";
  const kept = verified.filter((v) => (isNl ? hiresInNetherlands(v) : v.live));
  const live = kept.map((v) => v.board);
  if (isNl) {
    const offMarket = verified.filter((v) => v.live && !hiresInNetherlands(v));
    console.log(`  with NL postings: ${kept.length} (${kept.reduce((n, v) => n + v.nlPostings, 0)} NL jobs)   live but none in NL: ${offMarket.length}`);
    for (const v of kept) console.log(`    keep  ${v.board.ats}/${v.board.token}  (${v.board.name}) — ${v.nlPostings} of ${v.postings} in NL`);
    for (const v of offMarket) console.log(`    skip  ${v.board.ats}/${v.board.token}  (${v.board.name}) — 0 of ${v.postings} in NL`);
  }

  const rows = toBoardCsvRows(live, source.market);
  if (dryRun) {
    console.log(`\n--dry-run: would append ${rows.length} rows to ${registryPath}`);
    console.log(`           registry would become ${existing.length + rows.length} boards`);
    for (const row of rows.slice(0, 10)) console.log(`           ${row}`);
    if (rows.length > 10) console.log(`           … ${rows.length - 10} more`);
    return;
  }

  appendFileSync(registryPath, `${rows.join("\n")}\n`, "utf8");
  const after = parseBoardRegistry(readFileSync(registryPath, "utf8"));
  console.log(`\n✓ Appended ${rows.length} boards → ${registryPath}`);
  console.log(`  Registry: ${existing.length} → ${after.length} boards`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((err: unknown) => {
    console.error(err instanceof Error ? err.message : String(err));
    process.exit(1);
  });
}
