/**
 * Which stored not-sponsor companies does the CURRENT matcher accept? (T-101)
 * Pure string work against the committed register: no DB, no network, no writes.
 *
 *   sudo -n docker exec founderos-postgres psql -U founderos -d founderos -Atc \
 *     "select company, count(*) from agents.job_applications where created_at>now()-interval '14 days' \
 *      and sponsor_verdict='not-sponsor' group by 1 order by 2 desc" > /tmp/x-nl.txt
 *   node --import tsx/esm scripts/jobhunt-sponsor-rescreen.ts /tmp/x-nl.txt
 *
 * Input: `company|count` lines. Prints each company whose verdict is no longer
 * not-sponsor, and the row total that moves.
 */
import { readFileSync } from "node:fs";
import { matchSponsor } from "../src/tools/jobhunt/sponsor-match.js";
import { getSponsorIndex } from "../src/tools/jobhunt/sponsor-registry.js";

const path = process.argv[2];
if (!path) {
  console.error("usage: jobhunt-sponsor-rescreen.ts <company|count lines file>");
  process.exit(1);
}
const index = await getSponsorIndex();
let moved = 0;
let total = 0;
for (const line of readFileSync(path, "utf8").trim().split("\n")) {
  const [company = "", count = "1"] = line.split("|");
  total += Number(count);
  const m = matchSponsor(company, index);
  if (m.verdict === "not-sponsor") continue;
  moved += Number(count);
  const detail = m.registered_name ?? (m.candidates.length > 0 ? m.candidates.slice(0, 2).join(" / ") : m.evidence);
  console.log(`${company}\t${count}\t-> ${m.verdict}\t${detail}`);
}
console.log(`rows moved ${moved} of ${total}`);
