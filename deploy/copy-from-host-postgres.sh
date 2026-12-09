#!/usr/bin/env bash
# Copy the OLD live database (vaidyaos_prod on the server's shared Postgres) into the
# dedicated VaidyaOS database (`vaidyaos` inside the vaidya_db container).
#
#  - The source is only READ (pg_dump). It is never changed, so it stays as the rollback copy.
#  - The target database is DROPPED and recreated empty first, then restored.
#  - Row counts of every table are compared afterwards; any difference fails the script.
#
#   usage (on the server, as root):  ayur_backend/deploy/copy-from-host-postgres.sh
#   rehearsal from an existing dump: FROM_DUMP=/path/file.dump ayur_backend/deploy/copy-from-host-postgres.sh
set -euo pipefail

SRC_DB="${SRC_DB:-vaidyaos_prod}"
TARGET_DB=vaidyaos
DB_CONTAINER=vaidya_db
DUMP_DIR="${DUMP_DIR:-/srv/vaidyaos/backups/pre-switch}"
COUNT_SQL="select table_name||'='||(xpath('/row/c/text()', query_to_xml(format('select count(*) as c from public.%I', table_name), false, true, '')))[1]::text from information_schema.tables where table_schema='public' and table_type='BASE TABLE' and table_name <> '_prisma_migrations' order by 1"

docker exec "$DB_CONTAINER" pg_isready -h 127.0.0.1 -U postgres -q || { echo "$DB_CONTAINER is not ready" >&2; exit 1; }

if [ -n "${FROM_DUMP:-}" ]; then
  dump="$FROM_DUMP"
  echo "1/4 using existing dump $dump"
else
  mkdir -p "$DUMP_DIR"; chmod 700 "$DUMP_DIR"
  dump="$DUMP_DIR/${SRC_DB}-$(date -u +%Y-%m-%dT%H%M%SZ).dump"
  echo "1/4 dumping $SRC_DB (read-only) -> $dump"
  runuser -u postgres -- pg_dump -d "$SRC_DB" -Fc --no-owner --no-acl > "$dump"
  chmod 600 "$dump"
fi

echo "2/4 recreating an empty '$TARGET_DB' database in $DB_CONTAINER"
docker exec "$DB_CONTAINER" psql -X -q -U postgres -d postgres -v ON_ERROR_STOP=1 \
  -c "DROP DATABASE IF EXISTS $TARGET_DB WITH (FORCE)" \
  -c "CREATE DATABASE $TARGET_DB OWNER vaidyaos_app" \
  -c "REVOKE ALL ON DATABASE $TARGET_DB FROM PUBLIC"

echo "3/4 restoring (all objects owned by vaidyaos_app)"
docker exec -i "$DB_CONTAINER" pg_restore -U postgres -d "$TARGET_DB" \
  --no-owner --no-acl --role=vaidyaos_app --exit-on-error < "$dump"

echo "4/4 comparing row counts"
dst=$(docker exec "$DB_CONTAINER" psql -X -At -U postgres -d "$TARGET_DB" -c "$COUNT_SQL")
if [ -z "${FROM_DUMP:-}" ]; then
  src=$(PGOPTIONS='-c default_transaction_read_only=on' runuser -u postgres -- psql -X -At -d "$SRC_DB" -c "$COUNT_SQL")
  if [ "$src" != "$dst" ]; then
    echo "ROW COUNTS DIFFER (source < > copy):"; diff <(echo "$src") <(echo "$dst") || true
    exit 1
  fi
fi
echo "$dst" | tr '\n' ' '; echo
echo "copy OK: $(echo "$dst" | wc -l | tr -d ' ') tables. Dump kept at $dump"
