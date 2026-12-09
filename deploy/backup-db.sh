#!/usr/bin/env bash
# Daily backup of the dedicated VaidyaOS database (container vaidya_db).
# Installed on the server as /etc/cron.d/vaidyaos-backup (see deploy/README.md):
#   30 21 * * * root /root/vaidyaos_live/ayur_backend/deploy/backup-db.sh >> /srv/vaidyaos/backups/backup.log 2>&1
# (21:30 UTC = 03:00 IST). Keeps the last KEEP_DAYS days. Every dump is checked
# to be a readable archive before it is kept.
set -euo pipefail
DB_CONTAINER="${DB_CONTAINER:-vaidya_db}"
BACKUP_DIR="${BACKUP_DIR:-/srv/vaidyaos/backups/daily}"
KEEP_DAYS="${KEEP_DAYS:-14}"

mkdir -p "$BACKUP_DIR"; chmod 700 "$BACKUP_DIR"
out="$BACKUP_DIR/vaidyaos-$(date -u +%Y-%m-%dT%H%MZ).dump"

docker exec "$DB_CONTAINER" pg_dump -U postgres -d vaidyaos -Fc --no-owner > "$out.partial"
# A dump that pg_restore cannot list is not a backup.
docker exec -i "$DB_CONTAINER" pg_restore --list < "$out.partial" > /dev/null
mv "$out.partial" "$out"
chmod 600 "$out"

find "$BACKUP_DIR" -name 'vaidyaos-*.dump' -mtime "+$KEEP_DAYS" -delete
echo "$(date -u +%FT%TZ) backup ok: $(basename "$out") ($(du -h "$out" | cut -f1))"
