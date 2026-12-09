#!/usr/bin/env bash
# Run a command against the LOCAL throwaway Postgres only (docker container
# `vaidyaos_local_pg`, port 54329). Refuses anything that is not localhost, so a
# migration/test can never touch the remote database configured in .env.
#
#   scripts/with-local-db.sh vaidyaos_dev  npx prisma migrate deploy
#   scripts/with-local-db.sh vaidyaos_test npm test
set -euo pipefail
DB_NAME="${1:?usage: with-local-db.sh <db_name> <command...>}"; shift
export DATABASE_URL="${LOCAL_DATABASE_URL_BASE:-postgresql://vaidya:vaidya_local_only@127.0.0.1:54329}/${DB_NAME}"
case "$DATABASE_URL" in
  postgresql://*@127.0.0.1:*|postgresql://*@localhost:*) ;;
  *) echo "with-local-db: refusing, DATABASE_URL is not local" >&2; exit 1 ;;
esac
exec "$@"
