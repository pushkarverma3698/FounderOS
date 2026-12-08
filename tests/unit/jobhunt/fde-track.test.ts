/**
 * T-7: forward-deployed titles classify as their own `fde` track, and an fde row's CV
 * resolves to fde/cv.md when present and falls back to the master CV when absent.
 */
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { classifyTrack } from "../../../src/tools/jobhunt/tracks.js";

const CV = (tag: string) => `${tag} engineer. `.repeat(120);

describe("fde classification", () => {
  it.each([
    "Forward Deployed Engineer",
    
    "Forward Deployed Architect",
    "Senior Forward-Deployed Engineer",
    "FDE - Enterprise",
  ])("%s -> fde", (title) => {
    expect(classifyTrack(title)).toBe("fde");
  });

  it("does not steal other titles", () => {
    expect(classifyTrack("Backend Engineer")).toBe("backend");
    expect(classifyTrack("Staff Engineer")).toBe("backend");
    expect(classifyTrack("AI Engineer")).toBe("ai");
  });
});

describe("fde CV resolution", () => {
  let dir: string;
  const saved = { d: process.env["PERSONAL_CV_DIR"], p: process.env["PERSONAL_CV_PATH"] };
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "fde-cv-"));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    for (const [k, v] of [["PERSONAL_CV_DIR", saved.d], ["PERSONAL_CV_PATH", saved.p]] as const) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
  async function load() {
    process.env["PERSONAL_CV_DIR"] = join(dir, "cv");
    process.env["PERSONAL_CV_PATH"] = join(dir, "master.md");
    writeFileSync(join(dir, "master.md"), CV("MASTER"));
    vi.resetModules();
    return import("../../../src/tools/career.js");
  }

  it("reads fde/cv.md when present", async () => {
    const career = await load();
    mkdirSync(join(dir, "cv", "fde"), { recursive: true });
    writeFileSync(join(dir, "cv", "fde", "cv.md"), CV("FDE"));
    const r = career.readFullCvText("fde");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.path).toBe(join(dir, "cv", "fde", "cv.md"));
      expect(r.text).toContain("FDE");
    }
  });

  it("falls back to the master CV when fde/cv.md does not exist", async () => {
    const career = await load();
    const r = career.readFullCvText("fde");
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.path).toBe(join(dir, "master.md"));
      expect(r.text).toContain("MASTER");
    }
  });
});
