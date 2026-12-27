#!/usr/bin/env bash
# Red/green proof for a fix PR: the new tests must FAIL against the base's src/ and PASS on HEAD.
#   scripts/red-green.sh [<base-ref>] <test-file...>      (default base: origin/beta; pnpm red-green ...)
# Builds a temp worktree of HEAD, puts the base's non-test src/ files in it, runs the tests there (red),
# then runs them on HEAD (green), and prints a markdown block to paste into the PR body.
# Exit 0 only if the base run failed and the HEAD run passed.
set -uo pipefail

BASE=origin/beta
if [ $# -gt 0 ] && [ ! -e "$1" ]; then BASE=$1; shift; fi
if [ $# -eq 0 ]; then echo "usage: scripts/red-green.sh [<base-ref>] <test-file...>" >&2; exit 2; fi
TESTS=("$@")

ROOT=$(git rev-parse --show-toplevel)
cd "$ROOT" || exit 2
git rev-parse --verify -q "$BASE^{commit}" >/dev/null || { echo "unknown base ref: $BASE" >&2; exit 2; }
HEAD_SHA=$(git rev-parse --short HEAD)
BASE_SHA=$(git rev-parse --short "$BASE")

WT=$(mktemp -d "${TMPDIR:-/tmp}/red-green.XXXXXX")
cleanup() { git -C "$ROOT" worktree remove --force "$WT" >/dev/null 2>&1; rm -rf "$WT"; }
trap cleanup EXIT

git worktree add --detach -q "$WT" HEAD || exit 2
NM="$ROOT/node_modules"
[ -d "$NM" ] || NM="$(cd "$(git rev-parse --git-common-dir)/.." && pwd)/node_modules"
ln -s "$NM" "$WT/node_modules"
[ -f "$ROOT/.env" ] && cp "$ROOT/.env" "$WT/.env"

# src/ files that differ between base and HEAD, tests excluded: restore the base version, drop files HEAD added.
while IFS=$'\t' read -r status path; do
  case "$path" in src/*.test.ts|src/*.spec.ts) continue ;; esac
  if [ "$status" = "A" ]; then rm -f "$WT/$path"; else git -C "$WT" checkout "$BASE" -- "$path"; fi
done < <(git diff --name-status --no-renames "$BASE" HEAD -- src | awk -F'\t' '{print $1 "\t" $2}')

# Prints "<failed> <passed>" from vitest's `Tests  2 failed | 16 passed (18)` line.
run() {
  local dir=$1 out rc
  out=$(cd "$dir" && NO_COLOR=1 pnpm vitest run "${TESTS[@]}" 2>&1); rc=$?
  RUN_LOG=$out; RUN_RC=$rc
  local line; line=$(printf '%s\n' "$out" | grep -E '^ *Tests ' | tail -1)
  RUN_FAILED=$(printf '%s' "$line" | grep -oE '[0-9]+ failed' | grep -oE '[0-9]+' || true); RUN_FAILED=${RUN_FAILED:-0}
  RUN_PASSED=$(printf '%s' "$line" | grep -oE '[0-9]+ passed' | grep -oE '[0-9]+' || true); RUN_PASSED=${RUN_PASSED:-0}
}
summary() { # failed passed rc
  if [ "$3" -ne 0 ] && [ "$1" -eq 0 ]; then echo "did not run (exit $3)"; return; fi
  if [ "$1" -gt 0 ]; then echo "$1 failed | $2 passed"; else echo "$2 passed"; fi
}

run "$WT";   BASE_RC=$RUN_RC; BASE_F=$RUN_FAILED; BASE_P=$RUN_PASSED; BASE_LOG=$RUN_LOG
run "$ROOT"; HEAD_RC=$RUN_RC; HEAD_F=$RUN_FAILED; HEAD_P=$RUN_PASSED; HEAD_LOG=$RUN_LOG

echo '```'
echo "Red on $BASE ($BASE_SHA): $(summary "$BASE_F" "$BASE_P" "$BASE_RC")"
echo "Green on HEAD ($HEAD_SHA): $(summary "$HEAD_F" "$HEAD_P" "$HEAD_RC")"
echo '```'

STATUS=0
if [ "$BASE_RC" -eq 0 ]; then echo "NOT RED: the tests pass on $BASE, so they do not prove the fix." >&2; STATUS=1; fi
if [ "$HEAD_RC" -ne 0 ]; then echo "NOT GREEN: the tests fail on HEAD." >&2; printf '%s\n' "$HEAD_LOG" | tail -30 >&2; STATUS=1; fi
if [ "$BASE_RC" -ne 0 ] && [ "$BASE_F" -eq 0 ]; then echo "Base run died before reporting tests (import or syntax error?). Last lines:" >&2; printf '%s\n' "$BASE_LOG" | tail -15 >&2; fi
exit $STATUS
