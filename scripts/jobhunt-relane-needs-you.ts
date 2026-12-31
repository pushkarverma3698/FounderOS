/**
 * Dry re-lane report for `needs_you` rows that wait on questions the profile already answers (T-165).
 *
 * Reads the un-applied `needs_you` rows laned in the last 14 days, takes the question labels from each
 * `apply_lane_reason`, and runs every label through the current form brain with the real profile and dossier.
 * It prints how many rows would lose ALL their open questions, and the Repro count before and after.
 * It never writes: moving a row to `auto` needs a fresh prepare of the live form, which the normal prepare path
 * does. Lane, bot-check and cap rules are not touched.
 *
 *   node --env-file=.env --import tsx/esm scripts/jobhunt-relane-needs-you.ts
 *
 * A label is judged as a plain text field (the reason holds no option lists), so a select whose options do not
 * include the stored value can still stay open on the live form. The count is an upper bound for selects.
 */

import { sql } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { readApplyProfile, type ApplyProfile } from "../src/tools/jobhunt/apply-profile.js";
import { readCandidateDossier, type CandidateDossier } from "../src/tools/jobhunt/candidate-dossier.js";
import { buildFormFillPlan } from "../src/tools/jobhunt/form-brain.js";

export interface NeedsYouRow {
  readonly id: string;
  readonly company: string;
  readonly apply_lane_reason: string | null;
}

export interface RowVerdict {
  readonly id: string;
  readonly company: string;
  readonly labels: readonly string[];
  /** Labels the brain answers now. */
  readonly answered: readonly string[];
  /** Labels still open: these are the next blocker. */
  readonly open: readonly string[];
  /** The reason cut its list ("+N more"), so the rest are unknown. */
  readonly truncated: boolean;
}

/** The same pattern the Repro query uses. */
export const REPRO_REASON = /(degree|discipline|school|end date year|current company|nationality|preferred name)/i;

/** The question labels in "N required question(s) unanswered: a; b (+M more)". Empty for any other reason. */
export function labelsFromReason(reason: string | null): { readonly labels: readonly string[]; readonly truncated: boolean } {
  const m = /required question\(s\) unanswered: (.*)$/.exec(reason ?? "");
  if (!m) return { labels: [], truncated: false };
  const truncated = /\(\+\d+ more\)\s*$/.test(m[1]!);
  const body = m[1]!.replace(/\s*\(\+\d+ more\)\s*$/, "");
  return { labels: body.split("; ").map((s) => s.trim()).filter(Boolean), truncated };
}

export function judgeRow(row: NeedsYouRow, profile: ApplyProfile, dossier?: CandidateDossier): RowVerdict {
  const { labels, truncated } = labelsFromReason(row.apply_lane_reason);
  const answered: string[] = [];
  const open: string[] = [];
  for (const label of labels) {
    const plan = buildFormFillPlan([{ selector: "#q", type: "text", label, required: true }], profile, {}, dossier);
    (plan[0] && plan[0].kind !== "ask" ? answered : open).push(label);
  }
  return { id: row.id, company: row.company, labels, answered, open, truncated };
}

/** Rows that lose every open question: nothing left open, nothing hidden behind "+N more". */
export const losesAllQuestions = (v: RowVerdict): boolean => v.labels.length > 0 && v.open.length === 0 && !v.truncated;

export function summarise(rows: readonly NeedsYouRow[], profile: ApplyProfile, dossier?: CandidateDossier) {
  const verdicts = rows.map((r) => judgeRow(r, profile, dossier));
  const repro = (vs: readonly RowVerdict[], after: boolean) =>
    vs.filter((v) => (after ? !losesAllQuestions(v) : true) && REPRO_REASON.test(rows.find((r) => r.id === v.id)?.apply_lane_reason ?? "")).length;
  return {
    verdicts,
    total: rows.length,
    losingAll: verdicts.filter(losesAllQuestions).length,
    reproBefore: repro(verdicts, false),
    reproAfter: repro(verdicts, true),
  };
}

async function main(): Promise<void> {
  const res = (await db.execute(
    sql`SELECT id, company, apply_lane_reason
        FROM agents.job_applications
        WHERE apply_lane = 'needs_you' AND applied_at IS NULL
          AND apply_lane_at > now() - interval '14 days'
        ORDER BY apply_lane_at DESC`,
  )) as unknown as { rows?: NeedsYouRow[] };
  const rows = res.rows ?? (res as unknown as NeedsYouRow[]);
  const read = await readApplyProfile();
  if (!read.ok) throw new Error(`apply profile unreadable: ${read.reason}`);
  const dossier = (await readCandidateDossier()) ?? undefined;
  const s = summarise(rows, read.profile, dossier);
  console.log(`DRY RUN — nothing written. needs_you rows laned in the last 14 days: ${s.total}`);
  console.log(`Rows that lose all open questions: ${s.losingAll}`);
  console.log("\nRepro count (reason matches degree|discipline|school|end date year|current company|nationality|preferred name)");
  console.log(`| before | after |\n|---|---|\n| ${s.reproBefore} | ${s.reproAfter} |`);
  const stuck = new Map<string, number>();
  for (const v of s.verdicts) for (const q of v.open) stuck.set(q, (stuck.get(q) ?? 0) + 1);
  console.log("\nNext blocker, by question (rows):");
  for (const [q, n] of [...stuck.entries()].sort((a, b) => b[1] - a[1]).slice(0, 25)) console.log(`  ${n}  ${q}`);
  console.log("\nRows now clear:");
  for (const v of s.verdicts.filter(losesAllQuestions)) console.log(`  ${v.id}  ${v.company}  [${v.labels.join("; ")}]`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main()
    .then(() => process.exit(0))
    .catch((err: unknown) => {
      console.error("Re-lane report failed:", (err as Error).message);
      process.exit(1);
    });
}
