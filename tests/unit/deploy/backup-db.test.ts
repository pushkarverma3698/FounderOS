/**
 * T-120: nightly dumps hold personal data, so only their owner may read them.
 * Runs deploy/backup-db.sh with a stand-in docker, then reads the modes it left.
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const SCRIPT = fileURLToPath(new URL("../../../deploy/backup-db.sh", import.meta.url));
const mode = (p: string) => (statSync(p).mode & 0o777).toString(8);

let dir: string;
let backups: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "backup-db-"));
  backups = join(dir, "backups");
  mkdirSync(join(dir, "bin"));
  writeFileSync(join(dir, "bin", "docker"), "#!/bin/sh\necho 'select 1;'\n");
  chmodSync(join(dir, "bin", "docker"), 0o755);
});
afterEach(() => rmSync(dir, { recursive: true, force: true }));

const run = () =>
  spawnSync("bash", [SCRIPT], {
    encoding: "utf8",
    env: { ...process.env, PATH: `${join(dir, "bin")}:${process.env.PATH}`, BACKUP_DIR: backups },
  });

describe("backup-db.sh", () => {
  it("writes a dump only its owner can read, in a folder only its owner can open", () => {
    const r = run();
    expect(r.status, r.stderr).toBe(0);
    const dumps = readdirSync(backups).filter((f) => f.startsWith("founderos-"));
    expect(dumps).toHaveLength(1);
    expect(mode(join(backups, dumps[0] ?? ""))).toBe("600");
    expect(mode(backups)).toBe("700");
  });

  it("tightens dumps an older version left readable, and the owner can still read them", () => {
    mkdirSync(backups, { mode: 0o775 });
    const old = join(backups, "founderos-20261220-031701.sql.gz");
    writeFileSync(old, "x");
    chmodSync(old, 0o664);
    expect(run().status).toBe(0);
    expect(mode(old)).toBe("600");
    expect(statSync(old).size).toBe(1);
  });

  it("keeps the 14-day clean-up: an old dump goes, a recent one stays", () => {
    mkdirSync(backups);
    const stale = join(backups, "founderos-20261101-031701.sql.gz");
    const fresh = join(backups, "founderos-20261219-031701.sql.gz");
    writeFileSync(stale, "x");
    writeFileSync(fresh, "x");
    const old = new Date(Date.now() - 20 * 86400_000);
    utimesSync(stale, old, old);
    expect(run().status).toBe(0);
    const left = readdirSync(backups);
    expect(left).not.toContain("founderos-20261101-031701.sql.gz");
    expect(left).toContain("founderos-20261219-031701.sql.gz");
  });
});
