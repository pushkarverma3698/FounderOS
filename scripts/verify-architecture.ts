/**
 * FounderOS — Architectural fitness functions (v3 anti-slop invariants)
 * ======================================================================
 * CI gate that makes architectural decay a BUILD FAILURE instead of a code-review
 * opinion. Ratchet design: pre-existing violations are pinned in
 * governance/architecture-baseline.json and may only DECREASE. Any new violation
 * fails immediately; when a phase deletes debt, run with --update-baseline to
 * lower the pin (raising it by hand is the one thing reviewers must reject).
 *
 * Rules (see AGENTS.md + the approved v3 plan):
 *   R1 gateway-imports   nothing outside src/gateway + src/jobs (the composition root) imports gateway
 *   R2 kernel-purity     retired 2026-10-10 with the kernel; src/kernel is now a tombstone (R6)
 *   R3 fail-open-catch   `.catch(() =>` swallows require an `allow-failopen:` tag
 *   R4 loc-budget        no src file over 400 lines
 *   R5 regex-routing     exported *_RE control-flow regexes outside the kernel
 *   R6 tombstones        deleted slop modules must STAY deleted (hard fail)
 *   R7 orphan-subsystem  every src/ subsystem is imported by src/ or a script
 *   R8 unawaited-handler `void handler(req, res)` with no `.catch(` needs `allow-void: <reason>` (a rejection exits the bot)
 *   R9 env-not-in-example every env var src/ reads is a key in .env.example (RUNTIME_ENV is the allowlist)
 *
 * Usage:
 *   node --import tsx/esm scripts/verify-architecture.ts            # verify
 *   node --import tsx/esm scripts/verify-architecture.ts --update-baseline
 */

import { readFileSync, readdirSync, statSync, existsSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = new URL("..", import.meta.url).pathname.replace(/\/$/, "");
const BASELINE_PATH = join(ROOT, "governance", "architecture-baseline.json");

/** Modules deleted by the v3 kill order. Re-creating one fails CI hard (no ratchet). */
export const TOMBSTONES: string[] = [
  // The three-layer control split (audit §6) — never again:
  "src/gateway/office-run.ts",
  "src/gateway/execution-guard.ts",
  "src/gateway/pre-router.ts",
  "src/gateway/task-ledger.ts",
  // Regex fast-path bypasses of the graph:
  "src/gateway/inbox-fast-path.ts",
  "src/gateway/github-read-fast-path.ts",
  "src/gateway/shell-hitl-fast-path.ts",
  // The LLM supervisor + flag-gated alternate topologies:
  "src/agents/office.ts",
  // v2's supervisor file name. The dispatcher is src/kernel/supervisor.ts (pure
  // code). A brief written from the stale v2 founder_context named this path,
  // and #763 re-created it to satisfy the brief (reverted 2026-09-29).
  "src/agents/supervisor.ts",
  // #763's "Jev AI System 1": canned "Mission cancelled" / "System status:
  // operational" replies ahead of the planner — a fast path under a new name.
  "src/services/jev-ai.ts",
  "src/agents/engineering-domain.ts",
  "src/agents/revenue-domain.ts",
  "src/agents/creative-department.ts",
  // Typed-object-smuggled-through-prose handoff:
  "src/agents/handoff-engineering.ts",
  // The VPS apply-submit lane (founder decision, 2026-08-25): the Mac client
  // (mac-client/mac_client/apply.py — the founder's own click submits) is the
  // one apply lane now. /apply (src/gateway/apply-commands.ts, deleted) and
  // submitApplication both retired the same day.
  "src/agents/agent-tools/jobhunt-apply.ts",
  "src/gateway/apply-commands.ts",
  // The VPS Playwright driver those two called (orphan sweep, 2026-08-25):
  // apply-headless.ts's previewApplyFlow/submitApplyFlow had exactly the two
  // callers above, both already gone; apply-driver.ts and apply-scrape.ts had
  // no caller once apply-headless.ts was; apply-fill.ts's decision logic (the
  // eligibility/consent/captcha rules) had no remaining caller once all three
  // were dead, its own selectors already ported into mac-client's adapters.py.
  "src/tools/jobhunt/apply-headless.ts",
  "src/tools/jobhunt/apply-driver.ts",
  "src/tools/jobhunt/apply-scrape.ts",
  "src/tools/jobhunt/apply-fill.ts",
  // Composio (founder decision 2026-10-05, "delete composio as we don't use it"):
  // gws + LinkedIn direct are the only backends; ADR-029's rollback path is retired.
  "src/infra/composio.ts",
  "src/infra/providers/google-composio.ts",
  "src/infra/providers/linkedin-composio.ts",
  // The OpenDots GitHub-label pipeline (founder 2026-10-13, "simplify the setup"): a hand-built scheduler, queue and
  // dispatcher over features OpenDots already has (scheduled tasks, each Dot's computer). Dots lead claude/agy
  // directly through run-bg; recurring work is an OpenDots scheduled task.
  "deploy/opendots/team-shift",
  "deploy/opendots/chief-run",
  "deploy/opendots/team-lib.sh",
  "deploy/opendots/team-stream",
  "deploy/opendots/team",
  "deploy/opendots/shift-cron",
  "deploy/opendots/shift-notify",
  "deploy/opendots/add-dot.sh",
  "deploy/opendots/seed-cli-logins.sh",
  "src/types/composio.d.ts",
  // The jobs-only cut (founder decision 2026-10-10, docs/plans/2026-10-10-opendots-migration.md
  // Phase 3): prod runs src/jobs/main.ts and nothing else. The kernel, the planner, the coding
  // pipeline and the general-purpose gateway live on only at tag archive/founderos-v3.
  "src/index.ts",
  "src/kernel",
  "src/goals",
  "src/eval",
  "src/proof",
  "src/gateway/telegram.ts",
  "src/gateway/kernel-boot.ts",
  "src/gateway/kernel-run.ts",
  "src/infra/scheduler.ts",
];

/** Frozen trees (founder decision 2026-07-07): excluded from every rule. */
const FROZEN = ["apps/", "client/", "Github/"];

export interface Violation {
  rule: string;
  file: string;
  detail: string;
}

export interface RuleResult {
  rule: string;
  violations: Violation[];
}

// ── File walking ──────────────────────────────────────────────────────────────

function walk(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (entry === "node_modules" || entry.startsWith(".")) continue;
      walk(full, out);
    } else if (entry.endsWith(".ts") && !entry.endsWith(".d.ts")) {
      out.push(full);
    }
  }
  return out;
}

function srcFiles(): Array<{ rel: string; text: string }> {
  return walk(join(ROOT, "src"))
    .map((f) => relative(ROOT, f))
    .filter((rel) => !FROZEN.some((p) => rel.startsWith(p)))
    .map((rel) => ({ rel, text: readFileSync(join(ROOT, rel), "utf8") }));
}

/**
 * Files scanned for reachability only — never treated as subsystems themselves.
 * package.json runs scripts/, so they are explicit entrypoints: a subsystem
 * imported only by a script is reachable, not dead.
 */
function scriptFiles(): Array<{ rel: string; text: string }> {
  const dir = join(ROOT, "scripts");
  if (!existsSync(dir)) return [];
  return walk(dir)
    .map((f) => relative(ROOT, f))
    .map((rel) => ({ rel, text: readFileSync(join(ROOT, rel), "utf8") }));
}

// ── Rules (pure — take file list, return violations) ──────────────────────────

const IMPORT_RE = /^\s*(?:import|export)\s[^;]*?from\s+["']([^"']+)["']/gm;

export function importsOf(text: string): string[] {
  const specs: string[] = [];
  for (const m of text.matchAll(IMPORT_RE)) specs.push(m[1]!);
  return specs;
}

/** Resolve a relative import specifier to a repo-relative path prefix (no ext). */
export function resolveImport(fromRel: string, spec: string): string | null {
  if (!spec.startsWith(".")) return null; // package import
  const dir = fromRel.split("/").slice(0, -1);
  const parts = spec.replace(/\.js$/, "").split("/");
  const stack = [...dir];
  for (const p of parts) {
    if (p === ".") continue;
    else if (p === "..") stack.pop();
    else stack.push(p);
  }
  return stack.join("/");
}

export function ruleGatewayImports(files: Array<{ rel: string; text: string }>): RuleResult {
  const violations: Violation[] = [];
  for (const { rel, text } of files) {
    if (rel.startsWith("src/gateway/") || rel.startsWith("src/jobs/")) continue;
    for (const spec of importsOf(text)) {
      const resolved = resolveImport(rel, spec);
      if (resolved?.startsWith("src/gateway/")) {
        violations.push({ rule: "gateway-imports", file: rel, detail: `imports ${resolved}` });
      }
    }
  }
  return { rule: "gateway-imports", violations };
}

/** `.catch(() =>` — the swallow signature. Tag the line (or the one above) with `allow-failopen: <reason>`. */
export function ruleFailOpenCatch(files: Array<{ rel: string; text: string }>): RuleResult {
  const violations: Violation[] = [];
  for (const { rel, text } of files) {
    const lines = text.split("\n");
    lines.forEach((line, i) => {
      if (/\.catch\(\s*\(\s*\)\s*=>/.test(line) || /\.catch\(\s*\(\w+\)\s*=>\s*(null|undefined|false|0|\[\]|\{\})\s*\)/.test(line)) {
        const tagged = line.includes("allow-failopen:") || (i > 0 && lines[i - 1]!.includes("allow-failopen:"));
        if (!tagged) {
          violations.push({ rule: "fail-open-catch", file: rel, detail: `line ${i + 1}: ${line.trim().slice(0, 80)}` });
        }
      }
    });
  }
  return { rule: "fail-open-catch", violations };
}

export const LOC_BUDGET = 400;

export function ruleLocBudget(files: Array<{ rel: string; text: string }>): RuleResult {
  const violations: Violation[] = [];
  for (const { rel, text } of files) {
    const loc = text.split("\n").length;
    if (loc > LOC_BUDGET) {
      violations.push({ rule: "loc-budget", file: rel, detail: `${loc} lines (budget ${LOC_BUDGET})` });
    }
  }
  return { rule: "loc-budget", violations };
}

/** Exported SCREAMING_CASE *_RE regex consts outside src/kernel — routing/claim regexes are kernel-only, and since 2026-10-10 there is no kernel. */
export function ruleRegexRouting(files: Array<{ rel: string; text: string }>): RuleResult {
  const violations: Violation[] = [];
  for (const { rel, text } of files) {
    if (rel.startsWith("src/kernel/")) continue;
    const lines = text.split("\n");
    lines.forEach((line, i) => {
      if (/^export const [A-Z0-9_]*_RE\b/.test(line)) {
        violations.push({ rule: "regex-routing", file: rel, detail: `line ${i + 1}: ${line.trim().slice(0, 80)}` });
      }
    });
  }
  return { rule: "regex-routing", violations };
}

export function ruleTombstones(root: string = ROOT): RuleResult {
  const violations: Violation[] = TOMBSTONES.filter((p) => existsSync(join(root, p))).map((p) => ({
    rule: "tombstones",
    file: p,
    detail: "deleted module has been re-created — the kill order is permanent",
  }));
  return { rule: "tombstones", violations };
}

// ── R8 / R9 ───────────────────────────────────────────────────────────────────

/**
 * R8 — `void handler(req, res)` fires a request handler and drops its promise. If it rejects (an aborted POST body,
 * a bug), src/jobs/main.ts exits on the unhandled rejection. Chain `.catch(` on the call, or tag the line (or the
 * one above) with `allow-void: <reason>`. The call may span lines: the statement runs to the next `;`.
 */
export function ruleUnawaitedHandler(files: Array<{ rel: string; text: string }>): RuleResult {
  const violations: Violation[] = [];
  const call = /\bvoid\s+[A-Za-z_$][\w$.]*\(\s*(?:req|request)\s*,\s*(?:res|response)\b/g;
  for (const { rel, text } of files) {
    const lines = text.split("\n");
    for (const m of text.matchAll(call)) {
      const end = text.indexOf(";", m.index);
      const stmt = text.slice(m.index, end === -1 ? undefined : end + 1);
      if (stmt.includes(".catch(")) continue;
      const line = text.slice(0, m.index).split("\n").length; // 1-based
      if (lines[line - 1]!.includes("allow-void:") || (line > 1 && lines[line - 2]!.includes("allow-void:"))) continue;
      violations.push({ rule: "unawaited-handler", file: rel, detail: `line ${line}: ${lines[line - 1]!.trim().slice(0, 80)}` });
    }
  }
  return { rule: "unawaited-handler", violations };
}

/** Vars the runtime or the OS provides, not config an operator sets. Keep this short. */
export const RUNTIME_ENV: readonly string[] = ["NODE_ENV", "HOME", "PATH", "CI", "USER", "TMPDIR", "PWD", "SHELL", "TZ", "LANG"];

/** Every env var name src/ reads: `process.env.X`, `process.env["X"]`, `intEnv("X")`, `boolEnv("X")`, and the zod keys in config.ts. */
export function envVarsRead(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(/process\.env(?:\.([A-Z][A-Z0-9_]*)|\[\s*["']([A-Z][A-Z0-9_]*)["']\s*\])/g)) found.add((m[1] ?? m[2])!);
  for (const m of text.matchAll(/\b(?:intEnv|boolEnv)\(\s*["']([A-Z][A-Z0-9_]*)["']/g)) found.add(m[1]!);
  for (const m of text.matchAll(/^\s+([A-Z][A-Z0-9_]{2,}):\s*z\./gm)) found.add(m[1]!);
  return [...found];
}

/** Keys of `.env.example`: `NAME=` and the commented `# NAME=` form both document a var. */
export function envExampleKeys(example: string): Set<string> {
  return new Set([...example.matchAll(/^#?\s*([A-Z][A-Z0-9_]*)\s*=/gm)].map((m) => m[1]!));
}

export function ruleEnvNotInExample(files: Array<{ rel: string; text: string }>, example: string): RuleResult {
  const keys = envExampleKeys(example);
  const violations: Violation[] = [];
  for (const { rel, text } of files) {
    for (const name of envVarsRead(text)) {
      if (keys.has(name) || RUNTIME_ENV.includes(name)) continue;
      violations.push({ rule: "env-not-in-example", file: rel, detail: `${name} is read but missing from .env.example` });
    }
  }
  return { rule: "env-not-in-example", violations };
}

// ── Ratchet ───────────────────────────────────────────────────────────────────

type Baseline = Record<string, number>;

export function checkRatchet(results: RuleResult[], baseline: Baseline): { ok: boolean; report: string[] } {
  const report: string[] = [];
  let ok = true;
  for (const r of results) {
    const pinned = baseline[r.rule] ?? 0;
    const n = r.violations.length;
    if (n > pinned) {
      ok = false;
      report.push(`✗ ${r.rule}: ${n} violations (baseline ${pinned}) — NEW DEBT, fix it or it doesn't merge:`);
      for (const v of r.violations.slice(0, 25)) report.push(`    ${v.file} — ${v.detail}`);
    } else if (n < pinned) {
      report.push(`✓ ${r.rule}: ${n} (baseline ${pinned}) — debt reduced; run --update-baseline to pin the win`);
    } else {
      report.push(`✓ ${r.rule}: ${n} (= baseline)`);
    }
  }
  return { ok, report };
}

/**
 * R7 — a src/ subsystem nothing can reach is dead weight that reads as live.
 *
 * "Reach" means imported from outside its own directory by another src/ module
 * OR by a script in `roots`. Counting src/ importers alone names src/proof and
 * src/eval dead — both are live via `pnpm proof:*` and `pnpm eval` — and a CI
 * gate that publishes live subsystems as deletable is worse than no gate.
 *
 * A subsystem that holds a process entrypoint (`entrypoints`, read from
 * package.json) is reachable by definition: src/jobs is started by `pnpm start`,
 * and nothing imports a process's own main file.
 *
 * Directories are derived from `files`, so a directory holding only ambient
 * .d.ts declarations (src/types) is not a subsystem: nothing imports a global
 * declaration, and deleting it breaks the build.
 */
export function ruleOrphanSubsystem(
  files: Array<{ rel: string; text: string }>,
  roots: Array<{ rel: string; text: string }> = [],
  entrypoints: readonly string[] = [],
): RuleResult {
  const subsystems = new Set<string>();
  for (const { rel } of files) {
    const [root, dir, ...rest] = rel.split("/");
    if (root !== "src" || rest.length === 0) continue; // top-level file, not a subsystem
    subsystems.add(dir!);
  }

  const violations: Violation[] = [];
  for (const dir of subsystems) {
    const prefix = `src/${dir}/`;
    if (entrypoints.some((e) => e.startsWith(prefix))) continue;
    const isReachable = [...files, ...roots].some(
      ({ rel, text }) =>
        !rel.startsWith(prefix) && // ignore internal references
        importsOf(text).some((spec) => {
          const resolved = resolveImport(rel, spec);
          return resolved?.startsWith(prefix) || resolved === `src/${dir}`;
        }),
    );
    if (isReachable) continue;
    violations.push({
      rule: "orphan-subsystem",
      file: prefix,
      detail: "nothing outside the directory imports it, and no script entrypoint reaches it",
    });
  }
  return { rule: "orphan-subsystem", violations };
}

/** src/ files package.json runs directly (`dist/src/x.js` and `src/x.ts` both name src/x.ts). */
export function packageEntrypoints(packageJson: string): string[] {
  const scripts = Object.values((JSON.parse(packageJson) as { scripts?: Record<string, string> }).scripts ?? {});
  const found = new Set<string>();
  for (const cmd of scripts) {
    for (const m of cmd.matchAll(/(?:dist\/)?(src\/[\w./-]+?)\.(?:ts|js)\b/g)) found.add(`${m[1]}.ts`);
  }
  return [...found];
}

// ── Main ──────────────────────────────────────────────────────────────────────

export function runAllRules(): RuleResult[] {
  const files = srcFiles();
  return [
    ruleGatewayImports(files),
    ruleFailOpenCatch(files),
    ruleLocBudget(files),
    ruleRegexRouting(files),
    ruleOrphanSubsystem(files, scriptFiles(), packageEntrypoints(readFileSync(join(ROOT, "package.json"), "utf8"))),
    ruleUnawaitedHandler(files),
    ruleEnvNotInExample(files, readFileSync(join(ROOT, ".env.example"), "utf8")),
  ];
}

const isMain = process.argv[1]?.endsWith("verify-architecture.ts");
if (isMain) {
  const results = runAllRules();
  const tomb = ruleTombstones();

  if (process.argv.includes("--update-baseline")) {
    const baseline: Baseline = Object.fromEntries(results.map((r) => [r.rule, r.violations.length]));
    writeFileSync(BASELINE_PATH, JSON.stringify(baseline, null, 2) + "\n");
    console.log(`Baseline written to ${relative(ROOT, BASELINE_PATH)}:`, baseline);
    process.exit(0);
  }

  const baseline: Baseline = existsSync(BASELINE_PATH)
    ? (JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as Baseline)
    : {};
  const { ok, report } = checkRatchet(results, baseline);
  for (const line of report) console.log(line);

  if (tomb.violations.length > 0) {
    for (const v of tomb.violations) console.error(`✗ TOMBSTONE: ${v.file} — ${v.detail}`);
    process.exit(1);
  }
  if (!ok) process.exit(1);
  console.log("Architecture gates green.");
}
