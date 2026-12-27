/**
 * Production model allowlist & free-only fallback guard (T-128, AGENTS.md hard limit 4)
 * ====================================================================================
 * Pins every OpenRouter slug rendered by scripts/apply-prod-env-overrides.sh to a
 * checked-in allowlist verified live against https://openrouter.ai/api/v1/models
 * (keyless, $0), and asserts every *_FALLBACK_MODELS entry ends in `:free`.
 *
 * Also referenced by scripts/apply-prod-env-overrides.sh for the free-only fallback
 * rule. Update LIVE_OPENROUTER_MODEL_ALLOWLIST only after verifying the slug live
 * with `pnpm verify:models`.
 */

import { describe, expect, it } from "vitest";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
  FALLBACK_MODEL_ENV_KEYS,
  extractOpenRouterSlug,
  findModelConfigIssues,
  parseConfiguredModelSlugs,
} from "../../../scripts/check-openrouter-models.js";

const OVERRIDES_SCRIPT_PATH = fileURLToPath(
  new URL("../../../scripts/apply-prod-env-overrides.sh", import.meta.url),
);
const CHECKER_SCRIPT_PATH = fileURLToPath(
  new URL("../../../scripts/check-openrouter-models.ts", import.meta.url),
);

/**
 * Verified live on https://openrouter.ai/api/v1/models on 2026-12-25.
 * Dead slugs removed on 2026-12-25:
 *   - inclusionai/ling-3.0-flash (404 no longer available)
 *   - nvidia/nemotron-3-super-120b-a12b:free (404 unavailable for free)
 */
const LIVE_OPENROUTER_MODEL_ALLOWLIST = new Set<string>([
  "google/gemini-3.8-flash",
  "google/gemini-3.1-flash-lite",
  "nvidia/nemotron-3.5-lightning:free",
  "google/gemma-4-31b-it:free",
  "z-ai/glm-5.3:free",
]);

describe("apply-prod-env-overrides.sh — live allowlist & free-only fallbacks", () => {
  const scriptText = readFileSync(OVERRIDES_SCRIPT_PATH, "utf8");
  const config = parseConfiguredModelSlugs(scriptText);

  it("configures only OpenRouter slugs present in the checked-in live allowlist and keeps every fallback :free", () => {
    expect(findModelConfigIssues(config, LIVE_OPENROUTER_MODEL_ALLOWLIST)).toEqual([]);
  });

  it("keeps WORKER_AGENT_MODEL on a free slug and every fallback list on at least two distinct :free slugs", () => {
    const workerPrimary = config["WORKER_AGENT_MODEL"] ?? [];
    expect(workerPrimary).toHaveLength(1);
    expect(workerPrimary[0]?.endsWith(":free")).toBe(true);

    const plannerPrimary = config["AGENT_MODEL"]?.[0];
    for (const key of FALLBACK_MODEL_ENV_KEYS) {
      const entries = config[key] ?? [];
      expect(entries.length, `${key} has at least two fallback slugs`).toBeGreaterThanOrEqual(2);
      expect(new Set(entries).size, `${key} fallback slugs are distinct`).toBe(entries.length);
      for (const entry of entries) {
        expect(entry.endsWith(":free"), `${key} entry ${entry} must end in :free`).toBe(true);
        expect(entry, `${key} must not duplicate WORKER_AGENT_MODEL`).not.toBe(workerPrimary[0]);
        expect(entry, `${key} must not duplicate AGENT_MODEL`).not.toBe(plannerPrimary);
      }
    }
  });
});

describe("check-openrouter-models helpers", () => {
  const SAMPLE_SCRIPT = [
    "# primary_model=openrouter:ignored/commented",
    "primary_model=openrouter:google/gemini-3.8-flash",
    "worker_model=openrouter:nvidia/nemotron-3.5-lightning:free",
    `printf '%s\\n' "AGENT_MODEL=$primary_model"`,
    `printf '%s\\n' 'AGENT_FALLBACK_MODELS=openrouter:google/gemma-4-31b-it:free,openrouter:z-ai/glm-5.3:free'`,
    `printf '%s\\n' 'JUDGE_MODEL=openrouter:google/gemini-3.1-flash-lite'`,
    `printf '%s\\n' "WORKER_AGENT_MODEL=$worker_model"`,
    `printf '%s\\n' 'WORKER_FALLBACK_MODELS=openrouter:google/gemma-4-31b-it:free,openrouter:z-ai/glm-5.3:free'`,
    `printf '%s\\n' 'PLANNER_FALLBACK_MODELS=openrouter:google/gemma-4-31b-it:free,openrouter:z-ai/glm-5.3:free'`,
  ].join("\n");

  it("parses shell variable expansions and ignores commented lines", () => {
    const parsed = parseConfiguredModelSlugs(SAMPLE_SCRIPT);
    expect(parsed["AGENT_MODEL"]).toEqual(["openrouter:google/gemini-3.8-flash"]);
    expect(parsed["WORKER_AGENT_MODEL"]).toEqual(["openrouter:nvidia/nemotron-3.5-lightning:free"]);
    expect(parsed["WORKER_FALLBACK_MODELS"]).toEqual([
      "openrouter:google/gemma-4-31b-it:free",
      "openrouter:z-ai/glm-5.3:free",
    ]);
  });

  it("reports zero issues when all slugs are live and every fallback is :free (true negative)", () => {
    const parsed = parseConfiguredModelSlugs(SAMPLE_SCRIPT);
    expect(findModelConfigIssues(parsed, LIVE_OPENROUTER_MODEL_ALLOWLIST)).toEqual([]);
  });

  it("flags a retired slug absent from the live catalogue (true positive)", () => {
    const deadScript = SAMPLE_SCRIPT.replace("nvidia/nemotron-3.5-lightning:free", "inclusionai/ling-3.0-flash");
    const issues = findModelConfigIssues(parseConfiguredModelSlugs(deadScript), LIVE_OPENROUTER_MODEL_ALLOWLIST);
    expect(issues).toEqual([
      expect.stringContaining('WORKER_AGENT_MODEL slug "inclusionai/ling-3.0-flash"'),
    ]);
  });

  it("flags a paid fallback slug missing :free even if it exists in OpenRouter (true positive)", () => {
    const paidFallback = SAMPLE_SCRIPT.replace(
      "AGENT_FALLBACK_MODELS=openrouter:google/gemma-4-31b-it:free,openrouter:z-ai/glm-5.3:free",
      "AGENT_FALLBACK_MODELS=openrouter:google/gemini-3.1-flash-lite,openrouter:z-ai/glm-5.3:free",
    );
    const issues = findModelConfigIssues(parseConfiguredModelSlugs(paidFallback), LIVE_OPENROUTER_MODEL_ALLOWLIST);
    expect(issues).toEqual([
      expect.stringContaining('AGENT_FALLBACK_MODELS entry "openrouter:google/gemini-3.1-flash-lite"'),
    ]);
  });

  it("extracts bare slugs only for openrouter: entries", () => {
    expect(extractOpenRouterSlug("openrouter:z-ai/glm-5.3:free")).toBe("z-ai/glm-5.3:free");
    expect(extractOpenRouterSlug("google-genai:gemini-3.8-flash")).toBeNull();
  });

  it("exits non-zero from the CLI when a configured slug is absent and 0 when all are live (offline --models-file)", () => {
    const dir = mkdtempSync(join(tmpdir(), "check-openrouter-models-"));
    const catalogPath = join(dir, "models.json");
    writeFileSync(
      catalogPath,
      JSON.stringify({ data: [...LIVE_OPENROUTER_MODEL_ALLOWLIST].map((id) => ({ id })) }),
    );
    const badScriptPath = join(dir, "bad.sh");
    writeFileSync(badScriptPath, SAMPLE_SCRIPT.replace("nvidia/nemotron-3.5-lightning:free", "inclusionai/ling-3.0-flash"));
    const goodScriptPath = join(dir, "good.sh");
    writeFileSync(goodScriptPath, SAMPLE_SCRIPT);

    const bad = spawnSync("node", ["--import", "tsx/esm", CHECKER_SCRIPT_PATH, badScriptPath, "--models-file", catalogPath], {
      encoding: "utf8",
    });
    expect(bad.status).toBe(1);
    expect(bad.stderr).toContain('inclusionai/ling-3.0-flash');

    const good = spawnSync("node", ["--import", "tsx/esm", CHECKER_SCRIPT_PATH, goodScriptPath, "--models-file", catalogPath], {
      encoding: "utf8",
    });
    expect(good.status).toBe(0);
    expect(good.stdout).toContain("OK:");
  });
});
