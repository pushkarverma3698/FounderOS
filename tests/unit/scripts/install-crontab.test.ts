/**
 * deploy/install-crontab.sh contract (T-46). Runs the REAL script with a stub `crontab` on PATH that
 * keeps its table in a file, so nothing touches a real crontab.
 */
import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../../deploy/install-crontab.sh", import.meta.url));

function setup(initial: string | null, opts: { failWrite?: boolean; failRead?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "crontab-test-"));
  const table = join(dir, "table");
  if (initial !== null) writeFileSync(table, initial);
  const read = opts.failRead
    ? 'echo "crontab: permission denied" >&2; exit 2'
    : '[ -f "$T" ] || { echo "no crontab for x" >&2; exit 1; }; cat "$T"';
  const write = opts.failWrite ? "cat >/dev/null; exit 1" : 'cat > "$T"';
  writeFileSync(
    join(dir, "crontab"),
    `#!/usr/bin/env bash\nT="${table}"\nif [ "$1" = "-l" ]; then\n  ${read}\nelif [ "$1" = "-" ]; then\n  ${write}\nfi\n`,
  );
  chmodSync(join(dir, "crontab"), 0o755);
  const run = (...args: string[]) =>
    spawnSync("bash", [SCRIPT, ...args], {
      env: { ...process.env, PATH: `${dir}:${process.env.PATH}`, APP_DIR: "/opt/founderos" },
      encoding: "utf8",
    });
  return { run, read: () => readFileSync(table, "utf8") };
}

const OTHER = "5 * * * * /usr/bin/other-job\n# my note\n";

describe("deploy/install-crontab.sh", () => {
  it("writes both lines in a marked block and keeps other lines untouched", () => {
    const t = setup(OTHER);
    expect(t.run().status).toBe(0);
    const out = t.read();
    expect(out.startsWith(OTHER)).toBe(true);
    expect(out).toContain("*/2 * * * * /opt/founderos/deploy/watchdog.sh");
    expect(out).toContain("17 3 * * * /opt/founderos/deploy/backup-db.sh");
    expect(out).toContain("# BEGIN founderos-managed");
  });

  it("is idempotent", () => {
    const t = setup(OTHER);
    t.run();
    const first = t.read();
    expect(t.run().status).toBe(0);
    expect(t.read()).toBe(first);
  });

  it("removes unmarked copies and a dead watchdog path, without duplicating", () => {
    const t = setup(
      `${OTHER}*/2 * * * * /home/founderos/bin/founderos-watchdog.sh >> /tmp/x.log 2>&1\n0 3 * * * /opt/founderos/deploy/backup-db.sh >> /var/log/b.log 2>&1\n`,
    );
    expect(t.run().status).toBe(0);
    const out = t.read();
    expect(out).not.toContain("founderos-watchdog.sh");
    expect(out.match(/backup-db\.sh/g)).toHaveLength(1);
    expect(out.match(/deploy\/watchdog\.sh/g)).toHaveLength(1);
    expect(out).toContain("5 * * * * /usr/bin/other-job");
  });

  it("works from an empty crontab", () => {
    const t = setup(null);
    expect(t.run().status).toBe(0);
    expect(t.read()).toContain("# END founderos-managed");
  });

  it("--dry-run prints the result and writes nothing", () => {
    const t = setup(OTHER);
    const r = t.run("--dry-run");
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("deploy/watchdog.sh");
    expect(t.read()).toBe(OTHER);
  });

  it("fails loudly when the crontab cannot be written or read", () => {
    expect(setup(OTHER, { failWrite: true }).run().status).not.toBe(0);
    expect(setup(OTHER, { failRead: true }).run().status).not.toBe(0);
  });
});
