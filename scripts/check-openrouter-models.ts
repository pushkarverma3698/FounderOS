/**
 * FounderOS — OpenRouter model slug liveness & free-fallback check ($0, no key)
 * =============================================================================
 * Reads the model assignments in scripts/apply-prod-env-overrides.sh, verifies
 * every OpenRouter slug appears in the live https://openrouter.ai/api/v1/models
 * catalogue, and enforces the hard limit that every *_FALLBACK_MODELS entry is
 * a `:free` slug (AGENTS.md hard limit 4: no paid OpenRouter fallback).
 *
 * Pure parsing/checking helpers are exported for unit tests (zero network).
 * CLI usage:
 *   pnpm verify:models
 *   node --import tsx/esm scripts/check-openrouter-models.ts
 */

import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

/** OpenRouter public catalogue endpoint — keyless and free. */
export const OPENROUTER_MODELS_URL = "https://openrouter.ai/api/v1/models";

/** Primary model keys configured by scripts/apply-prod-env-overrides.sh. */
export const PRIMARY_MODEL_ENV_KEYS = ["AGENT_MODEL", "JUDGE_MODEL", "WORKER_AGENT_MODEL"] as const;

/** Fallback chain keys — every entry must end in `:free`. */
export const FALLBACK_MODEL_ENV_KEYS = [
  "AGENT_FALLBACK_MODELS",
  "WORKER_FALLBACK_MODELS",
  "PLANNER_FALLBACK_MODELS",
] as const;

/** All model keys parsed from scripts/apply-prod-env-overrides.sh. */
export const ALL_MODEL_ENV_KEYS = [...PRIMARY_MODEL_ENV_KEYS, ...FALLBACK_MODEL_ENV_KEYS] as const;

const OPENROUTER_PREFIX = "openrouter:";
const FREE_SUFFIX = ":free";
const FETCH_TIMEOUT_MS = 15_000;

export type ConfiguredModels = Readonly<Record<string, readonly string[]>>;

function expandShellVars(value: string, shellVars: ReadonlyMap<string, string>): string {
  return value.replace(/\$\{?([A-Za-z_][A-Za-z0-9_]*)\}?/g, (_match, name: string) => shellVars.get(name) ?? "");
}

/**
 * Parse model environment assignments from scripts/apply-prod-env-overrides.sh.
 * Pure function: accepts the script text and resolves simple shell variable refs.
 */
export function parseConfiguredModelSlugs(scriptText: string): ConfiguredModels {
  const shellVars = new Map<string, string>();
  const result: Record<string, string[]> = {};
  const wantedKeys = new Set<string>(ALL_MODEL_ENV_KEYS);

  for (const rawLine of scriptText.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;

    const varMatch = /^([a-z_][a-z0-9_]*)=(['"]?)([^'"\s]+)\2$/.exec(line);
    if (varMatch) {
      shellVars.set(varMatch[1]!, expandShellVars(varMatch[3]!, shellVars));
      continue;
    }

    const printfMatch = /^printf\s+'%s\\n'\s+(['"])([A-Z0-9_]+)=(.*)\1$/.exec(line);
    if (!printfMatch) continue;
    const key = printfMatch[2]!;
    if (!wantedKeys.has(key)) continue;
    const quote = printfMatch[1]!;
    const rawValue = printfMatch[3]!;
    const expanded = quote === '"' ? expandShellVars(rawValue, shellVars) : rawValue;
    result[key] = expanded
      .split(",")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
  }

  return result;
}

/** Extract the bare OpenRouter slug after `openrouter:`, or null for other providers. */
export function extractOpenRouterSlug(entry: string): string | null {
  const trimmed = entry.trim();
  if (!trimmed.startsWith(OPENROUTER_PREFIX)) return null;
  const slug = trimmed.slice(OPENROUTER_PREFIX.length);
  return slug.length > 0 ? slug : null;
}

/**
 * Validate configured model assignments against a set of live OpenRouter model IDs.
 * Returns a list of human-readable issues; an empty array means all checks pass.
 */
export function findModelConfigIssues(
  config: ConfiguredModels,
  liveIds: ReadonlySet<string>,
): readonly string[] {
  const issues: string[] = [];
  const fallbackSet = new Set<string>(FALLBACK_MODEL_ENV_KEYS);

  for (const key of ALL_MODEL_ENV_KEYS) {
    const entries = config[key];
    if (!entries || entries.length === 0) {
      issues.push(`${key} is missing or empty in scripts/apply-prod-env-overrides.sh`);
      continue;
    }
    for (const entry of entries) {
      if (fallbackSet.has(key) && !entry.endsWith(FREE_SUFFIX)) {
        issues.push(`${key} entry "${entry}" violates the free-only fallback rule (must end in ${FREE_SUFFIX})`);
      }
      const slug = extractOpenRouterSlug(entry);
      if (slug && !liveIds.has(slug)) {
        issues.push(`${key} slug "${slug}" is not present in OpenRouter ${OPENROUTER_MODELS_URL}`);
      }
    }
  }

  return issues;
}

/** Fetch the live OpenRouter model IDs without an API key ($0). */
export async function fetchLiveOpenRouterModelIds(url = OPENROUTER_MODELS_URL): Promise<ReadonlySet<string>> {
  const res = await fetch(url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS) });
  if (!res.ok) {
    throw new Error(`OpenRouter model catalogue returned HTTP ${res.status} from ${url}`);
  }
  const body = (await res.json()) as { data?: unknown };
  if (!Array.isArray(body.data)) {
    throw new Error(`OpenRouter model catalogue at ${url} did not return a data array`);
  }
  const ids = new Set<string>();
  for (const item of body.data) {
    const id = (item as { id?: unknown } | null)?.id;
    if (typeof id === "string" && id.length > 0) ids.add(id);
  }
  if (ids.size === 0) {
    throw new Error(`OpenRouter model catalogue at ${url} returned zero model IDs`);
  }
  return ids;
}

/** Load model IDs from a local OpenRouter /api/v1/models JSON snapshot (offline CLI testing). */
function readModelIdsFromFile(filePath: string): ReadonlySet<string> {
  const body = JSON.parse(readFileSync(resolve(filePath), "utf8")) as { data?: unknown };
  if (!Array.isArray(body.data)) {
    throw new Error(`OpenRouter model snapshot at ${filePath} did not contain a data array`);
  }
  const ids = new Set<string>();
  for (const item of body.data) {
    const id = (item as { id?: unknown } | null)?.id;
    if (typeof id === "string" && id.length > 0) ids.add(id);
  }
  if (ids.size === 0) {
    throw new Error(`OpenRouter model snapshot at ${filePath} contained zero model IDs`);
  }
  return ids;
}

function parseCliArgs(argv: readonly string[]): { readonly scriptPath: string; readonly modelsFile?: string } {
  const defaultScript = resolve(fileURLToPath(new URL(".", import.meta.url)), "apply-prod-env-overrides.sh");
  let scriptPath = defaultScript;
  let modelsFile: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    if (arg === "--models-file") {
      const next = argv[i + 1];
      if (!next) throw new Error("--models-file requires a path");
      modelsFile = next;
      i += 1;
      continue;
    }
    scriptPath = resolve(arg);
  }
  return { scriptPath, ...(modelsFile ? { modelsFile } : {}) };
}

async function main(): Promise<void> {
  const { scriptPath, modelsFile } = parseCliArgs(process.argv.slice(2));
  const scriptText = readFileSync(scriptPath, "utf8");
  const config = parseConfiguredModelSlugs(scriptText);
  const liveIds = modelsFile ? readModelIdsFromFile(modelsFile) : await fetchLiveOpenRouterModelIds();
  const issues = findModelConfigIssues(config, liveIds);

  if (issues.length > 0) {
    for (const issue of issues) console.error(`FAIL: ${issue}`);
    console.error(`\nOpenRouter model check FAILED: ${issues.length} issue(s) against ${liveIds.size} live models.`);
    process.exit(1);
  }

  const checkedCount = ALL_MODEL_ENV_KEYS.flatMap((k) => config[k] ?? []).filter((e) => extractOpenRouterSlug(e) !== null).length;
  console.log(`OK: ${checkedCount} OpenRouter model entries verified against ${liveIds.size} live models; all fallbacks are :free.`);
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;
if (isMain) {
  main().catch((err) => {
    console.error(`OpenRouter model check ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  });
}
