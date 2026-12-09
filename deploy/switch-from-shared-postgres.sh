#!/usr/bin/env bash
# ONE-TIME switch of the live site from the shared host Postgres (vaidyaos_prod) to the
# dedicated vaidya_db container. Run on the server as root, at a quiet hour:
#   /root/vaidyaos_live/ayur_backend/deploy/switch-from-shared-postgres.sh
#
# Prerequisites (deploy/README.md, "Prepare"): vaidya_db running, db.env, new compose file,
# old images saved to /srv/vaidyaos/rollback, docker-compose.rollback.yml written.
#
# Safety:
#  - vaidyaos_prod is only ever READ; it stays as the rollback copy.
#  - fails during copy/migration  -> the old backend is started again automatically.
#  - new version not healthy       -> automatic rollback to the old code + old database.
# Downtime is from step 1 until "SITE BACK UP" (a few minutes).
set -eEuo pipefail
cd /root/vaidyaos_live
FILTER='^\s*$|Update available|major update|pris.ly|Run the following|npm i |^[┌│└]|Container .* (Running|Creating|Created)|Network .* (Creating|Created)|Loaded Prisma|Prisma schema loaded|Datasource "db"'
log(){ echo "[$(date -u +%H:%M:%S) UTC] $*"; }
quiet(){ "$@" 2>&1 | { grep -vE "$FILTER" || true; }; }
STAGE=pre
on_err() {
  rc=$?
  trap - ERR
  log "ERROR during stage '$STAGE' (exit $rc)"
  case "$STAGE" in
    down)
      log "starting the OLD backend again (old database was never changed)"
      docker start vaidya_backend >/dev/null && log "old backend is back" ;;
    newup)
      log "ROLLING BACK to the old code + old database"
      docker image inspect vaidyaos_rollback/backend:pre-v2 vaidyaos_rollback/frontend:pre-v2 >/dev/null 2>&1 \
        || gunzip -c /srv/vaidyaos/rollback/pre-v2-images.tar.gz | docker load >/dev/null
      docker rm -f vaidya_backend vaidya_frontend >/dev/null 2>&1 || true
      docker compose -f docker-compose.rollback.yml up -d 2>&1 | tail -3
      log "rolled back; check https://vaidyaos.weblystics.com" ;;
  esac
  exit $rc
}
trap on_err ERR

log "0. pre-checks (old site still serving)"
if ! docker image inspect vaidyaos_live-backend vaidyaos_live-frontend >/dev/null 2>&1; then
  log "new images missing (nightly prune); building now"
  docker compose build backend > /root/vaidya_build_switch.log 2>&1
  docker compose build frontend >> /root/vaidya_build_switch.log 2>&1
fi
[ "$(docker inspect vaidya_db --format '{{.State.Health.Status}}')" = healthy ]
test -s /srv/vaidyaos/rollback/pre-v2-images.tar.gz
docker image inspect vaidyaos_rollback/backend:pre-v2 vaidyaos_rollback/frontend:pre-v2 >/dev/null 2>&1 \
  || gunzip -c /srv/vaidyaos/rollback/pre-v2-images.tar.gz | docker load >/dev/null
docker compose -f docker-compose.rollback.yml config --quiet
log "   images, database, rollback: ready"

NGX=$(readlink -f /etc/nginx/sites-enabled/vaidyaos)
if ! awk '/location \/api\/ \{/,/\}/' "$NGX" | grep -q 'X-Forwarded-For'; then
  cp -p "$NGX" /srv/vaidyaos/rollback/nginx-vaidyaos.pre-v2
  sed -i '/location \/api\/ {/,/}/ s|^\(\s*\)proxy_set_header X-Real-IP \$remote_addr;|&\n\1proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;\n\1proxy_set_header X-Forwarded-Proto $scheme;|' "$NGX"
  if nginx -t >/dev/null 2>&1; then
    systemctl reload nginx
    log "   nginx: /api/ now passes the visitor address (old backend ignores it)"
  else
    cp -p /srv/vaidyaos/rollback/nginx-vaidyaos.pre-v2 "$NGX"
    log "   nginx config test failed; restored the original. Stopping before any downtime."
    exit 1
  fi
fi
awk '/location \/api\/ \{/,/\}/' "$NGX"

STAGE=down
log "1. stopping the old backend: DOWNTIME STARTS"
T0=$(date +%s)
docker stop vaidya_backend >/dev/null

log "2. final copy of vaidyaos_prod (read-only) into vaidya_db"
ayur_backend/deploy/copy-from-host-postgres.sh | tail -2

log "3. first-time migration"
quiet ayur_backend/deploy/migrate.sh first-time

log "4. production settings for the new backend (old file kept as .env.pre-v2)"
APP=$(grep '^APP_DB_PASSWORD=' db.env | cut -d= -f2-)
JWT=$(openssl rand -base64 48 | tr -d '\n')
( umask 077
  printf '%s\n' \
    "NODE_ENV=production" \
    "PORT=5000" \
    "DATABASE_URL=postgresql://vaidyaos_app:${APP}@vaidya_db:5432/vaidyaos" \
    "JWT_SECRET=${JWT}" \
    "ALLOWED_ORIGINS=https://vaidyaos.weblystics.com" \
    "COOKIE_SECURE=true" \
    "TRUST_PROXY=1" > ayur_backend/.env.v2 )
mv ayur_backend/.env.v2 ayur_backend/.env
chmod 600 ayur_backend/.env
grep -oE '^[A-Z_]+=' ayur_backend/.env | tr -d '=' | tr '\n' ' '; echo

STAGE=newup
log "5. starting the new backend + frontend"
docker rm -f vaidya_backend vaidya_frontend >/dev/null
docker compose up -d --no-build backend frontend 2>&1 | grep -E 'Started|rror' || true
ok=""
for i in $(seq 1 60); do curl -fsS http://127.0.0.1:5000/api/health >/dev/null 2>&1 && { ok=1; break; }; sleep 2; done
if [ -z "$ok" ]; then docker logs vaidya_backend 2>&1 | tail -20 | sed -E 's#(://[^:/@ ]+:)[^@ ]+@#\1***@#g'; false; fi
ok=""
for i in $(seq 1 60); do [ "$(curl -s -o /dev/null -w '%{http_code}' http://127.0.0.1:3005/login)" = 200 ] && { ok=1; break; }; sleep 2; done
[ -n "$ok" ]
curl -fsS https://vaidyaos.weblystics.com/api/health >/dev/null
log "SITE BACK UP after $(( $(date +%s) - T0 ))s of downtime"

STAGE=verify
trap - ERR
set +e
log "6. checks through the public domain"
echo "api health: $(curl -s https://vaidyaos.weblystics.com/api/health)"
echo "login page: HTTP $(curl -s -o /dev/null -w '%{http_code}' https://vaidyaos.weblystics.com/login)"
curl -sI https://vaidyaos.weblystics.com/login | grep -iE '^(x-frame-options|x-content-type-options|referrer-policy)' | tr -d '\r'
curl -sI https://vaidyaos.weblystics.com/api/health | grep -iE '^(strict-transport-security|x-powered-by|ratelimit-policy)' | tr -d '\r'
echo "listening:"; ss -ltn | awk '{print $4}' | grep -E ':(5000|3005|5432)$' | sort -u
docker ps --format '{{.Names}} | {{.Image}} | {{.Status}} | {{.Ports}}' | grep vaidya

log "7. nightly backup of vaidya_db"
printf '%s\n' \
  "# VaidyaOS: nightly dump of vaidya_db at 03:00 IST, kept 14 days (ayur_backend/deploy/backup-db.sh)" \
  "30 21 * * * root /root/vaidyaos_live/ayur_backend/deploy/backup-db.sh >> /srv/vaidyaos/backups/backup.log 2>&1" \
  > /etc/cron.d/vaidyaos-backup
chmod 644 /etc/cron.d/vaidyaos-backup
ayur_backend/deploy/backup-db.sh >> /srv/vaidyaos/backups/backup.log 2>&1; tail -1 /srv/vaidyaos/backups/backup.log
log "DONE"
