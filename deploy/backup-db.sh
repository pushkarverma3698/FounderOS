#!/usr/bin/env bash
# FounderOS — nightly Postgres backup. Dumps the DB to a local dir and prunes
# backups older than 14 days. The cron line (17 3 * * *) is installed by
# deploy/install-crontab.sh on every deploy; do not edit it with `crontab -e`.
#
# For off-box durability, sync BACKUP_DIR to a Hetzner Storage Box / S3 after
# the dump (rclone/restic) — a backup on the same disk does not survive disk loss.
set -euo pipefail
# T-120: dumps hold personal data. Only the owner may read them: new files 600, the folder 700, old dumps tightened.
umask 077

BACKUP_DIR="${BACKUP_DIR:-/opt/founderos/backups}"
RETENTION_DAYS="${RETENTION_DAYS:-14}"
STAMP="$(date +%Y%m%d-%H%M%S)"
OUT="$BACKUP_DIR/founderos-$STAMP.sql.gz"

mkdir -p "$BACKUP_DIR"
chmod 700 "$BACKUP_DIR"
find "$BACKUP_DIR" -maxdepth 1 -name 'founderos-*.sql.gz' -type f -exec chmod 600 {} +

echo "==> Dumping founderos -> $OUT"
docker exec founderos-postgres pg_dump -U founderos founderos | gzip > "$OUT"

echo "==> Pruning backups older than ${RETENTION_DAYS}d"
find "$BACKUP_DIR" -name 'founderos-*.sql.gz' -mtime "+$RETENTION_DAYS" -delete

echo "==> Backup complete: $(du -h "$OUT" | cut -f1)"
