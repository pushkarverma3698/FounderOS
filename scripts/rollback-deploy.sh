#!/usr/bin/env bash
# One-command prod rollback: dispatch deploy.yml with ref=<sha>.
#   scripts/rollback-deploy.sh [sha]   sha defaults to the commit before origin/main's head
# DRY_RUN=1 prints the gh command instead of running it.
# The next push to main deploys main again, so a rollback lasts until you revert or fix forward.
set -euo pipefail
repo="pushkarverma3698/FounderOS"
here="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
git fetch --quiet origin main
sha="${1:-$(git rev-parse origin/main~1)}"
"$here/verify-deploy-ref.sh" "$sha"
cmd=(gh workflow run deploy.yml -R "$repo" --ref main -f "ref=$sha")
if [ "${DRY_RUN:-}" = "1" ]; then
  printf '%q ' "${cmd[@]}"; echo
  exit 0
fi
"${cmd[@]}"
echo "Dispatched. Watch: gh run list -R $repo --workflow deploy.yml -L 1"
echo "Then confirm on the VPS: systemctl show founderos -p ActiveEnterTimestamp"
