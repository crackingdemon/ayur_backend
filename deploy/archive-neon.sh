#!/usr/bin/env bash
# Save a full copy of a Neon database to a local file. READ-ONLY on Neon.
# Run this on a laptop with docker before deleting a Neon project, so nothing is lost.
#
#   NEON_URL='postgresql://user:pass@ep-xxx.neon.tech/neondb?sslmode=require' \
#     ayur_backend/deploy/archive-neon.sh ~/vaidyaos-backups/neon
#
# Uses a throwaway postgres:17 container for pg_dump (Neon runs Postgres 17).
# To restore the file later (e.g. into the server's vaidya_db as a separate, unused archive DB):
#   docker exec vaidya_db createdb -U postgres vaidyaos_neon_archive
#   docker exec -i vaidya_db pg_restore -U postgres -d vaidyaos_neon_archive --no-owner --no-acl < neon-<date>.dump
set -euo pipefail
: "${NEON_URL:?set NEON_URL to the Neon connection string}"
case "$NEON_URL" in *neon.tech*) ;; *) echo "NEON_URL does not look like a Neon URL; refusing" >&2; exit 1 ;; esac

OUT_DIR="${1:-./neon-archive}"
mkdir -p "$OUT_DIR"; chmod 700 "$OUT_DIR"
out="$OUT_DIR/neon-$(date -u +%Y-%m-%dT%H%MZ).dump"

docker run --rm -e U="$NEON_URL" postgres:17-alpine sh -c 'pg_dump "$U" -Fc --no-owner --no-acl' > "$out.partial"
docker run --rm -i postgres:17-alpine pg_restore --list < "$out.partial" > /dev/null
mv "$out.partial" "$out"; chmod 600 "$out"
echo "Neon archived: $out ($(du -h "$out" | cut -f1))"
