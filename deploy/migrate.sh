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

baseline_diff() {
  run npx prisma migrate diff --from-config-datasource --to-schema prisma/preflight/baseline.schema.prisma --script \
    | grep -vE '^Loaded Prisma|^[┌│└]' | grep -vE '^\s*(--.*)?$' || true
}

if [ "${1:-}" = "first-time" ]; then
  echo "== 1/3 schema must equal the baseline"
  stmts=$(baseline_diff)
  if [ -n "$stmts" ]; then
    # Old databases were created with `prisma db push` and can lack indexes that the
    # code declared later. Adding a plain index changes no data, so that (and only
    # that) is fixed here, in one transaction. Anything else stops the script.
    if echo "$stmts" | grep -qvE '^CREATE INDEX "'; then
      echo "$stmts"
      echo "STOP: the database differs from the baseline schema in more than missing indexes. Nothing was changed." >&2
      exit 1
    fi
    echo "   only missing indexes ($(echo "$stmts" | wc -l | tr -d ' ')); adding them:"
    echo "$stmts" | sed 's/^/     /'
    { echo "BEGIN;"; echo "$stmts"; echo "COMMIT;"; } | run npx prisma db execute --stdin
    stmts=$(baseline_diff)
    if [ -n "$stmts" ]; then
      echo "$stmts"; echo "STOP: still differs from the baseline after adding indexes." >&2; exit 1
    fi
  fi
  echo "   matches baseline"
  echo "== 2/3 marking 0_init as already applied"
  run npx prisma migrate resolve --applied 0_init
fi

echo "== migrate deploy"
run npx prisma migrate deploy
run npx prisma migrate status
