/**
 * One-time re-lane for existing un-applied `auto` rows whose latest `job_auto_send_result`
 * reported a post-click bot-check challenge (T-153).
 *
 * Moves matching rows to `apply_lane = 'hand_off'` with reason
 * "Bot check appeared after Submit; submit it yourself". Never touches `applied_at`,
 * never submits anything, and keeps prepared answers intact.
 *
 * Dry-run by default:
 *   node --env-file=.env --import tsx/esm scripts/jobhunt-relane-challenged.ts
 *   node --env-file=.env --import tsx/esm scripts/jobhunt-relane-challenged.ts --apply
 */

import { sql } from "drizzle-orm";
import { db } from "../src/db/client.js";
import { RESULT_ACTION } from "../src/db/job-auto-send-queries.js";
import { urlHost } from "../src/tools/jobhunt/auto-send-rules.js";
import {
  hasPostClickChallenge,
  POST_CLICK_CHALLENGE_NEEDLE,
  POST_CLICK_CHALLENGE_REASON,
} from "../src/tools/jobhunt/held-submit.js";

export interface RelaneCandidate {
  readonly id: string;
  readonly company: string;
  readonly title: string;
  readonly url: string | null;
  readonly apply_lane: string | null;
  readonly apply_lane_reason?: string | null;
  readonly applied_at: Date | null;
  readonly last_result: string | null;
  readonly last_detail: string | null;
  readonly last_result_at: Date | null;
}

/** Pure filter: un-applied `auto` rows whose latest auto-send result reports a post-click challenge. */
export function selectRelaneTargets(rows: readonly RelaneCandidate[]): RelaneCandidate[] {
  return rows.filter(
    (r) =>
      r.apply_lane === "auto" &&
      r.applied_at === null &&
      hasPostClickChallenge(r.last_detail ?? undefined),
  );
}

/** Pure fixture transition matching the SQL UPDATE in `main()`. */
export function applyRelaneToFixture(rows: readonly RelaneCandidate[]): RelaneCandidate[] {
  const targetIds = new Set(selectRelaneTargets(rows).map((r) => r.id));
  return rows.map((r) =>
    targetIds.has(r.id)
      ? { ...r, apply_lane: "hand_off", apply_lane_reason: POST_CLICK_CHALLENGE_REASON }
      : r,
  );
}

/** Render the Repro summary grouped by `(host, result, chal, apply_lane, sent)`. */
export function formatReproTable(rows: readonly RelaneCandidate[]): string {
  const counts = new Map<string, number>();
  for (const r of rows) {
    const key = [
      urlHost(r.url) ?? "(no-host)",
      r.last_result ?? "(none)",
      String(hasPostClickChallenge(r.last_detail ?? undefined)),
      r.apply_lane ?? "(null)",
      String(r.applied_at !== null),
    ].join(" | ");
    counts.set(key, (counts.get(key) ?? 0) + 1);
  }
  const header = "host | result | chal | apply_lane | sent | count";
  const body = [...counts.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([key, count]) => `${key} | ${count}`);
  return [header, ...body].join("\n");
}

interface QueryRow {
  readonly id: string;
  readonly company: string;
  readonly title: string;
  readonly url: string | null;
  readonly apply_lane: string | null;
  readonly applied_at: Date | string | null;
  readonly last_result: string | null;
  readonly last_detail: string | null;
  readonly last_result_at: Date | string | null;
}

const toDate = (v: Date | string | null): Date | null => (v === null ? null : v instanceof Date ? v : new Date(v));

async function main(): Promise<void> {
  const apply = process.argv.includes("--apply");
  const pattern = `%${POST_CLICK_CHALLENGE_NEEDLE}%`;
  const res = (await db.execute(
    sql`SELECT j.id, j.company, j.title, j.url, j.apply_lane, j.applied_at,
               r.result AS last_result, r.detail AS last_detail, r.created_at AS last_result_at
        FROM agents.job_applications j
        JOIN LATERAL (
          SELECT a.payload->>'result' AS result, a.payload->>'detail' AS detail, a.created_at
          FROM agents.action_log a
          WHERE a.action = ${RESULT_ACTION}
            AND a.payload->>'rowId' = j.id::text
          ORDER BY a.created_at DESC
          LIMIT 1
        ) r ON true
        WHERE j.apply_lane = 'auto'
          AND j.applied_at IS NULL
          AND r.detail ILIKE ${pattern}
        ORDER BY r.created_at DESC`,
  )) as unknown as { rows?: QueryRow[] };
  const raw = res.rows ?? (res as unknown as QueryRow[]);
  const rows: RelaneCandidate[] = raw.map((r) => ({
    ...r,
    applied_at: toDate(r.applied_at),
    last_result_at: toDate(r.last_result_at),
  }));
  const targets = selectRelaneTargets(rows);
  console.log(`Found ${targets.length} un-applied auto row(s) with a post-click challenge.${apply ? "" : " DRY RUN — nothing written."}`);
  for (const r of targets) {
    console.log(`  ${urlHost(r.url) ?? "(no-host)"}  ${r.id}  ${r.company} — ${r.title}`);
  }
  if (targets.length > 0) {
    console.log(`\nBefore:\n${formatReproTable(targets)}`);
    console.log(`\nAfter:\n${formatReproTable(applyRelaneToFixture(targets))}`);
  }
  if (!apply) {
    console.log("\nDRY RUN — nothing written. Re-run with --apply to move these rows to hand_off.");
    return;
  }
  const now = new Date();
  let updated = 0;
  for (const r of targets) {
    const u = (await db.execute(
      sql`UPDATE agents.job_applications
          SET apply_lane = 'hand_off',
              apply_lane_reason = ${POST_CLICK_CHALLENGE_REASON},
              apply_lane_at = ${now.toISOString()}::timestamptz
          WHERE id = ${r.id}::uuid
            AND apply_lane = 'auto'
            AND applied_at IS NULL
          RETURNING id`,
    )) as unknown as { rows?: { id: string }[] };
    const hit = u.rows ?? (u as unknown as { id: string }[]);
    updated += hit.length;
  }
  console.log(`\nUpdated ${updated} of ${targets.length} row(s) to apply_lane='hand_off'.`);
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main()
    .then(() => process.exit(0))
    .catch((err: unknown) => {
      console.error("Re-lane failed:", (err as Error).message);
      process.exit(1);
    });
}
