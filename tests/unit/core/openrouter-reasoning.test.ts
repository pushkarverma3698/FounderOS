/**
 * The free worker model reasons by default. Until 2026-12-28 nothing told it not
 * to: every reply ran into the 4,096-token cap after ~54 s, past the 45 s worker
 * deadline, so CV tailoring and the first funded-startups digest got nothing.
 * These tests read the request body that really goes out, not the constructor.
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { getWorkerModel } from "../../../src/agents/model.js";

const overrides = readFileSync(
  fileURLToPath(new URL("../../../scripts/apply-prod-env-overrides.sh", import.meta.url)),
  "utf8",
);

/** Send one message through the worker model factory and return the request body. */
async function requestBodyFor(modelId: string): Promise<Record<string, unknown>> {
  vi.stubEnv("WORKER_AGENT_MODEL", modelId);
  const bodies: string[] = [];
  vi.stubGlobal("fetch", async (_url: unknown, init?: { body?: unknown }) => {
    bodies.push(String(init?.body));
    return Response.json({
      id: "x",
      object: "chat.completion",
      created: 0,
      model: "x",
      choices: [{ index: 0, finish_reason: "stop", message: { role: "assistant", content: "ok" } }],
      usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
    });
  });
  await getWorkerModel().invoke("hello");
  expect(bodies).toHaveLength(1);
  return JSON.parse(bodies[0] ?? "{}") as Record<string, unknown>;
}

describe("reasoning setting on OpenRouter requests", () => {
  beforeEach(() => vi.stubEnv("OPENROUTER_API_KEY", "test-key"));
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.unstubAllGlobals();
  });

  it("turns reasoning off for the worker model production runs", async () => {
    const workerModel = /^worker_model=(\S+)$/m.exec(overrides)?.[1] ?? "";
    const body = await requestBodyFor(workerModel);
    expect(body["model"]).toBe("nvidia/nemotron-3.5-lightning:free");
    expect(body["reasoning"]).toEqual({ enabled: false });
  });

  it("asks glm-5.3 for low effort, because its reasoning cannot be turned off", async () => {
    const body = await requestBodyFor("openrouter:z-ai/glm-5.3:free");
    expect(body["reasoning"]).toEqual({ effort: "low" });
  });

  it("sends no reasoning setting to the other configured models", async () => {
    for (const id of ["google/gemma-4-31b-it:free", "google/gemini-3.8-flash", "google/gemini-3.1-flash-lite"]) {
      expect(await requestBodyFor(`openrouter:${id}`), id).not.toHaveProperty("reasoning");
    }
  });
});
