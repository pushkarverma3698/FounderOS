/**
 * Weekly brain retirement pass (T-160), run by brain-sync.yml on Sundays: marks stale run-status notes and notes a later
 * same-project note replaced as SUPERSEDED (never deleted). `--dry-run` prints the plan and writes nothing.
 * Rule and tests: src/db/brain-retire.ts.
 */
import "./lib/require-env.js";
import { applyRetirements, loadActiveAgentRows, modelJudge, planRetirements, recordKeeps } from "../src/db/brain-retire.js";

async function main(): Promise<void> {
  const dry = process.argv.includes("--dry-run");
  const now = new Date();
  const rows = await loadActiveAgentRows();
  const plan = await planRetirements(rows, modelJudge, now);
  for (const r of plan.retirements) console.log(`  ${r.id} <- ${r.supersededBy ?? "none"}: ${r.reason}`);
  const marked = dry ? 0 : await applyRetirements(plan.retirements, now);
  if (!dry) await recordKeeps(plan.keeps);
  console.log(`brain-retire: ${rows.length} active agent rows, ${plan.judged} pairs judged, ${plan.kept} kept, ${plan.retirements.length} to retire${plan.cutShort ? " (time budget hit, rest next week)" : ""}, ${marked} marked SUPERSEDED${dry ? " (dry run)" : ""}`);
}

main().then(() => process.exit(0), (err) => {
  console.error("brain-retire failed:", err);
  process.exit(1);
});
