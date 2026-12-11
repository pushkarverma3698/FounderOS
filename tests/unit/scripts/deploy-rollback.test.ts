/**
 * T-71: deploy rollback. verify-deploy-ref.sh gates the ref (full SHA, ancestor of main);
 * deploy.yml / deploy.sh wire it in and stay unchanged for a push deploy.
 */
import { describe, it, expect, beforeAll, afterAll } from "vitest";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../../../", import.meta.url));
const read = (p: string) => readFileSync(join(root, p), "utf8");
const VERIFY = join(root, "scripts/verify-deploy-ref.sh");

let dir: string;
let onMain: string;
let offMain: string;
const git = (...a: string[]) =>
  execFileSync("git", ["-C", dir, "-c", "user.email=t@t", "-c", "user.name=t", ...a], { encoding: "utf8" }).trim();

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), "rollback-"));
  git("init", "-q", "-b", "main");
  git("commit", "-q", "--allow-empty", "-m", "a");
  onMain = git("rev-parse", "HEAD");
  git("commit", "-q", "--allow-empty", "-m", "b");
  git("checkout", "-q", "-b", "side", onMain);
  git("commit", "-q", "--allow-empty", "-m", "side");
  offMain = git("rev-parse", "HEAD");
  git("checkout", "-q", "main");
});
afterAll(() => rmSync(dir, { recursive: true, force: true }));

const run = (ref: string) => spawnSync("bash", [VERIFY, ref, "main"], { cwd: dir, encoding: "utf8" });

describe("verify-deploy-ref.sh", () => {
  it("accepts a full sha that is an ancestor of main", () => {
    expect(run(onMain).status).toBe(0);
  });
  it("rejects a short sha, a branch name and an empty ref", () => {
    expect(run(onMain.slice(0, 7)).status).toBe(2);
    expect(run("main").status).toBe(2);
    expect(run("").status).toBe(2);
  });
  it("rejects a sha that is not on main", () => {
    expect(run(offMain).status).toBe(3);
    expect(run("0".repeat(40)).status).toBe(3);
  });
});

describe("wiring", () => {
  const wf = read(".github/workflows/deploy.yml");
  it("deploy.yml has an optional ref input, passed via env, never interpolated into a script", () => {
    expect(wf).toMatch(/workflow_dispatch:\n\s+inputs:\n\s+ref:/);
    expect(wf).toMatch(/required: false/);
    expect(wf).toContain("DEPLOY_REF: ${{ inputs.ref }}");
    expect(wf).not.toMatch(/run:[^\n]*\$\{\{ *inputs/);
    expect(wf).toContain('emit DEPLOY_REF');
  });
  it("deploy.sh checks the ref before checking it out, and still deploys origin/$BRANCH by default", () => {
    const sh = read("deploy/deploy.sh");
    expect(sh).toContain('verify-deploy-ref.sh "$DEPLOY_REF"');
    expect(sh.indexOf("verify-deploy-ref.sh")).toBeLessThan(sh.indexOf('--detach "$DEPLOY_REF"'));
    expect(sh).toContain('git checkout --force --detach "origin/$BRANCH"');
  });
  it("rollback-deploy.sh dispatches nothing when the fetch or ref check fails", () => {
    const r = spawnSync("bash", [join(root, "scripts/rollback-deploy.sh"), onMain], {
      cwd: dir,
      encoding: "utf8",
      env: { ...process.env, DRY_RUN: "1" },
    });
    // No origin in the temp repo: the fetch fails first, which must stop it before any dispatch.
    expect(r.status).not.toBe(0);
    expect(r.stdout).not.toContain("workflow run");
  });
  it("is documented in prod-vps.md", () => {
    expect(read(".claude/rules/prod-vps.md")).toContain("scripts/rollback-deploy.sh");
  });
});
