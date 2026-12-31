/**
 * Brain Sync workflow — .github/workflows/brain-sync.yml, run for real in bash with stubbed commands.
 * T-159: `script_stop: true` makes drone-ssh add an exit-code check after every script line. After an
 * `else` that check reads the false `if` condition and quits 1, so the recall check never ran.
 */

import { describe, it, expect } from "vitest";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const WORKFLOW = readFileSync(fileURLToPath(new URL("../../../.github/workflows/brain-sync.yml", import.meta.url)), "utf8");

/** The `script: |` block, cut by indentation, as drone-ssh would send it. */
function sentScript(): string {
  const lines = WORKFLOW.split("\n");
  const start = lines.findIndex((l) => l.trim() === "script: |");
  const indent = (lines[start + 1] ?? "").search(/\S/);
  const body: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (line.trim() !== "" && line.search(/\S/) < indent) break;
    body.push(line.slice(indent));
  }
  if (!/^\s*script_stop:\s*true/m.test(WORKFLOW)) return body.join("\n");
  const check = 'rc=$? ; if [ $rc -ne 0 ]; then exit $rc; fi;';
  return body.map((l) => (l.endsWith("\\") ? l : `${l}\n${check}`)).join("\n");
}

function run(opts: { weekday: number; syncRc?: number; recall?: number }) {
  const stubs = `
    git() { echo abc1234; }; curl() { return 0; }; docker() { :; }
    date() { echo ${opts.weekday}; }; timeout() { shift; "$@"; }
    pnpm() { return ${opts.syncRc ?? 0}; }
    node() {
      case "$*" in *brain-recall-check*)
        echo "CALL $*" >&2; echo "recall@3 = ${opts.recall ?? 9}/10"; return ${(opts.recall ?? 9) >= 8 ? 0 : 1} ;;
      esac
    }`;
  const script = sentScript().replace("cd /opt/founderos", "cd .");
  const r = spawnSync("bash", ["-c", `${stubs}\n${script}`], { encoding: "utf8" });
  return { status: r.status, calls: r.stderr.split("\n").filter((l) => l.startsWith("CALL ")), out: r.stdout };
}

describe("brain-sync workflow script", () => {
  it("runs the recall check and passes on a weekday", () => {
    const r = run({ weekday: 4 });
    expect(r.calls).toHaveLength(1);
    expect(r.out).toContain("recall@3 = 9/10");
    expect(r.status).toBe(0);
  });

  it("holds the Sunday check to the recall read before retiring", () => {
    const r = run({ weekday: 7 });
    expect(r.calls.at(-1)).toContain("--min 9");
    expect(r.status).toBe(0);
  });

  it("still prints the final check when recall is already low on a Sunday", () => {
    const r = run({ weekday: 7, recall: 7 });
    expect(r.out).toContain("recall@3 before retire: 7");
    expect(r.calls.at(-1)).toContain("--min 7"); // the first read is piped, so only the final call is seen here
    expect(r.status).toBe(1);
  });

  it("runs the recall check after a failed sync, then fails the job", () => {
    const r = run({ weekday: 4, syncRc: 3 });
    expect(r.calls).toHaveLength(1);
    expect(r.status).toBe(3);
  });
});
