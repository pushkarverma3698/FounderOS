#!/usr/bin/env bash
set -euo pipefail

# --git-path resolves the real hooks dir in a main checkout and in a worktree
# (where .git is a file); hooks are shared across worktrees.
# A configured core.hooksPath (e.g. the VPS's shared, read-only hooks) owns the
# hooks: leave it alone rather than fail the install.
if git config --get core.hooksPath >/dev/null 2>&1; then
  echo "core.hooksPath is set; leaving git hooks to it."
  exit 0
fi

hooks_dir="$(git rev-parse --git-path hooks)"
mkdir -p "$hooks_dir"
cat << 'HOOK' > "$hooks_dir/pre-push"
#!/usr/bin/env bash
# Pre-push hook to verify branch name and architecture rules
pnpm verify:branch
pnpm verify:arch
HOOK
chmod +x "$hooks_dir/pre-push"
echo "Git pre-push hook installed."
