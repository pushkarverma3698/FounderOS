#!/usr/bin/env bash
# Gate for a rollback deploy: DEPLOY_REF must be a full 40-hex SHA that is an
# ancestor of origin/main (or main itself). Run in a git checkout after
# `git fetch origin main`. Exit 0 = ok, 2 = bad format, 3 = not on main.
#   scripts/verify-deploy-ref.sh <sha> [upstream-ref, default origin/main]
set -euo pipefail
ref="${1-}"
upstream="${2:-origin/main}"
if ! [[ "$ref" =~ ^[0-9a-f]{40}$ ]]; then
  echo "verify-deploy-ref: '$ref' is not a full 40-char lowercase SHA" >&2
  exit 2
fi
if ! git cat-file -e "$ref^{commit}" 2>/dev/null || ! git merge-base --is-ancestor "$ref" "$upstream"; then
  echo "verify-deploy-ref: $ref is not an ancestor of $upstream" >&2
  exit 3
fi
echo "verify-deploy-ref: $ref is on $upstream"
