import { it } from "vitest";
import { readFileSync } from "node:fs";
import { probeSponsorBoard, sponsorSlugs } from "/home/claude-agent/work/FounderOS/.claude/worktrees/feat-t108-sponsor-board-probe-finds-0-personio-and/src/tools/jobhunt/sponsor-board-probe.js";
it("x", async () => {
  for (const [sp, f, slug] of [["Adform B.V.","t-adform","adform"],["The Acorn Group B.V.","t-acorngroup","acorngroup"],["Alva Labs B.V.","t-alvalabs","alvalabs"],["Adform Netherlands B.V.","t-adform","adform"]] as const) {
    const body = readFileSync(`/tmp/x-t108/${f}.json`, "utf8");
    const fx = (async () => new Response(body, { status: 200, headers: {"content-type":"application/feed+json"} })) as unknown as typeof fetch;
    console.log(sp, sponsorSlugs(sp), await probeSponsorBoard(sp, slug, "teamtailor", fx));
  }
});
