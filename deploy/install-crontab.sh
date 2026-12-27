#!/usr/bin/env bash
# FounderOS — install the founderos user's crontab block (watchdog + nightly backup).
# Run by deploy/deploy.sh after the code sync, as the deploy user. Idempotent.
#
#   deploy/install-crontab.sh            install / refresh the block
#   deploy/install-crontab.sh --dry-run  print the resulting crontab, write nothing
#
# Only the block between the BEGIN/END markers is owned here. Every other line is
# kept as is, except unmarked copies of these two jobs (a line whose command is
# deploy/watchdog.sh, founderos-watchdog.sh or backup-db.sh), which are dropped so
# the jobs do not run twice. Fails loudly (non-zero) if the crontab cannot be read
# or written, or does not match after writing.
set -euo pipefail

APP_DIR="${APP_DIR:-/opt/founderos}"
BEGIN="# BEGIN founderos-managed (deploy/install-crontab.sh)"
END="# END founderos-managed"
DRY=0
case "${1:-}" in
  "") ;;
  --dry-run) DRY=1 ;;
  *) echo "usage: $0 [--dry-run]" >&2; exit 2 ;;
esac

BLOCK="$BEGIN
# Hung-bot watchdog: every 2 min. Silent while healthy; see CRON lines in syslog.
*/2 * * * * $APP_DIR/deploy/watchdog.sh >> /tmp/founderos-watchdog.log 2>&1
# Nightly Postgres backup, 03:17.
17 3 * * * $APP_DIR/deploy/backup-db.sh >> /tmp/founderos-backup.log 2>&1
$END"

# `crontab -l` exits 1 with "no crontab for <user>" when empty; any other failure is real.
if CURRENT="$(crontab -l 2>/tmp/founderos-crontab-err.$$)"; then :; else
  if grep -q "no crontab" /tmp/founderos-crontab-err.$$; then CURRENT=""; else
    cat /tmp/founderos-crontab-err.$$ >&2; rm -f /tmp/founderos-crontab-err.$$
    echo "install-crontab: cannot read crontab" >&2; exit 1
  fi
fi
rm -f /tmp/founderos-crontab-err.$$

KEPT="$(printf '%s\n' "$CURRENT" | awk -v b="$BEGIN" -v e="$END" '
  $0 == b { skip = 1; next }
  $0 == e { skip = 0; next }
  skip { next }
  /^[[:space:]]*#/ { print; next }
  /deploy\/watchdog\.sh|founderos-watchdog\.sh|backup-db\.sh/ { next }
  { print }
')"
# Trim trailing blank lines so repeated runs are byte-identical.
KEPT="$(printf '%s' "$KEPT" | sed -e :a -e '/^\n*$/{$d;N;ba' -e '}')"

if [ -n "$KEPT" ]; then NEW="$KEPT"$'\n'"$BLOCK"; else NEW="$BLOCK"; fi

if [ "$DRY" = 1 ]; then printf '%s\n' "$NEW"; exit 0; fi

printf '%s\n' "$NEW" | crontab -
AFTER="$(crontab -l)"
if [ "$AFTER" != "$NEW" ]; then
  echo "install-crontab: crontab does not match after write" >&2; exit 1
fi
echo "install-crontab: ok"
