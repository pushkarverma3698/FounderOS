/**
 * FounderOS — off-track title sample (READ ONLY, T-63)
 * =====================================================
 * Draws 200 random titles the track filter drops, per profile, from a small random set of public
 * ATS boards, and lists the ones that look like a software seat. Free: public board JSON only, no
 * keys, no database, no Apify.
 *
 *   pnpm tsx scripts/off-track-sample.ts --boards 60
 *   pnpm tsx scripts/off-track-sample.ts --boards 60 --age 720 --profile pushkar-nl-tech
 *
 * A listed title is a question for a person. A title rule needs a must-stay-off-track test.
 */

import { getFreeBoards } from "../src/tools/jobhunt/free-boards.js";
import { sweepBoards } from "../src/tools/jobhunt/free-ats-source.js";
import { listProfiles } from "../src/tools/jobhunt/profile-config.js";
import { describeAgeWindow, filterCandidates } from "../src/tools/jobhunt/free-ingest.js";
import { OFF_TRACK_SAMPLE_SIZE, drawSample, looksOnTrack } from "../src/tools/jobhunt/off-track-sample.js";

function arg(flag: string): string | undefined {
  const i = process.argv.indexOf(flag);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

async function main(): Promise<void> {
  const boardCount = Number(arg("--boards") ?? 60);
  const ageArg = arg("--age");
  const maxAge = ageArg === undefined ? undefined : Number(ageArg);
  const only = arg("--profile");
  const boards = drawSample(getFreeBoards(), boardCount);
  console.log(`off-track sample: ${boards.length} random boards, window ${describeAgeWindow(maxAge)}`);
  const sweep = await sweepBoards(boards);
  const now = new Date();
  for (const profile of listProfiles()) {
    if (only && profile.id !== only) continue;
    const titles = filterCandidates(sweep.candidates, now, maxAge, profile).offTrackTitles;
    const sample = drawSample(titles, OFF_TRACK_SAMPLE_SIZE);
    const flagged = sample.filter((t) => looksOnTrack(t, profile));
    console.log(`\n${profile.id}: ${titles.length} off-track titles, sampled ${sample.length}, look on-track ${flagged.length}`);
    for (const t of new Set(flagged)) console.log(`  ? ${t}`);
  }
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
