#!/usr/bin/env bash
# Apply Prisma migrations to the dedicated VaidyaOS database, using the NEW backend
# image in a one-off container (the running backend container is not touched).
#
#   ayur_backend/deploy/migrate.sh first-time
#       Only once, on a database that came from the old (pre-migrations) live DB:
#       1. proves the schema is exactly the baseline (prisma/preflight/baseline.schema.prisma),
#       2. marks migration 0_init as already applied,
#       3. applies the remaining migrations.
#   ayur_backend/deploy/migrate.sh
#       Later releases: just `prisma migrate deploy`.
#
# Run from anywhere; it works out the stack folder (/root/vaidyaos_live) itself.
set -euo pipefail
cd "$(dirname "$0")/../.."

APP_PW=$(grep -E '^APP_DB_PASSWORD=' db.env | head -1 | cut -d= -f2-)
[ -n "$APP_PW" ] || { echo "APP_DB_PASSWORD missing in db.env" >&2; exit 1; }
URL="postgresql://vaidyaos_app:${APP_PW}@vaidya_db:5432/vaidyaos"
run() { docker compose run --rm --no-deps -T -e DATABASE_URL="$URL" backend "$@"; }

if [ "${1:-}" = "first-time" ]; then
  echo "== 1/3 schema must equal the baseline (expect: empty migration)"
  diff_out=$(run npx prisma migrate diff --from-config-datasource --to-schema prisma/preflight/baseline.schema.prisma --script)
  if echo "$diff_out" | grep -qiE '^\s*(CREATE|ALTER|DROP)\b'; then
    echo "$diff_out"
    echo "STOP: the database does not match the baseline schema. Nothing was changed." >&2
    exit 1
  fi
  echo "   matches baseline"
  echo "== 2/3 marking 0_init as already applied"
  run npx prisma migrate resolve --applied 0_init
fi

echo "== migrate deploy"
run npx prisma migrate deploy
run npx prisma migrate status
