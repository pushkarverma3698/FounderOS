/**
 * Nightly brain upkeep (T-73), run by brain-sync.yml after `pnpm brain:sync`: marks near-duplicate agent-written
 * (ide_mcp) rows SUPERSEDED. Rule and tests: src/db/brain-prune.ts. Retired docs are marked by their own
 * `**Status:** Superseded` line, which brain:sync applies.
 */
import "./lib/require-env.js";
import { pruneNearDuplicates } from "../src/db/brain-prune.js";

pruneNearDuplicates()
  .then((n) => {
    console.log(`brain-prune: ${n} near-duplicate ide_mcp rows marked SUPERSEDED`);
    process.exit(0);
  })
  .catch((err) => {
    console.error("brain-prune failed:", err);
    process.exit(1);
  });
