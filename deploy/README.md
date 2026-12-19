# VaidyaOS: server deployment runbook

Site `https://vaidyaos.weblystics.com` (nginx, Let's Encrypt) on a shared server.
The server also runs other apps with their own containers and databases. **Only ever touch
the three `vaidya_*` containers and the files listed here.**

This repository is public: never commit `.env`, `db.env`, dumps, or server addresses/passwords.

## Layout

```
/root/vaidyaos_live/
  docker-compose.yml        copy of ayur_backend/deploy/docker-compose.yml
  db.env                    POSTGRES_PASSWORD, APP_DB_PASSWORD   (chmod 600, never committed)
  ayur_backend/             git checkout (main)  + .env  (chmod 600, never committed)
  ayur_frontend/            git checkout (main)  + .env  (public NEXT_PUBLIC_* values only)
/srv/vaidyaos/
  pgdata/                   database files of vaidya_db (host folder: survives docker prune)
  backups/daily/            nightly dumps, 14 days   (cron: /etc/cron.d/vaidyaos-backup)
  backups/pre-switch/       dumps taken during the move off the shared Postgres
  rollback/                 saved images of the previous release
```

Containers (compose project `vaidyaos_live`, always run with `docker compose`, the v2 plugin):

| container         | what                    | reachable from                                    |
|-------------------|-------------------------|---------------------------------------------------|
| `vaidya_db`       | Postgres 17, VaidyaOS only | backend only (internal docker network, no port) |
| `vaidya_backend`  | API                     | `127.0.0.1:5000` → nginx `/api/`                  |
| `vaidya_frontend` | Next.js                 | `127.0.0.1:3005` → nginx `/`                      |

The database has **no published port** and is on an `internal: true` network, so it cannot be
reached from the internet or from other containers. To look at it:
`docker exec -it vaidya_db psql -U postgres -d vaidyaos`.

## Backend `.env` (production values)

```
NODE_ENV=production
PORT=5000
DATABASE_URL=postgresql://vaidyaos_app:<APP_DB_PASSWORD>@vaidya_db:5432/vaidyaos
JWT_SECRET=<random, at least 32 chars:  openssl rand -base64 48>
ALLOWED_ORIGINS=https://vaidyaos.weblystics.com
COOKIE_SECURE=true
TRUST_PROXY=1
```

`TRUST_PROXY=1` needs nginx to send the visitor's address on `/api/`, otherwise every user
shares one rate-limit bucket (10 bad logins anywhere would lock everyone out). The
`location /api/` block in `/etc/nginx/sites-available/vaidyaos` must contain:

```
proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
proxy_set_header X-Forwarded-Proto $scheme;
```

## Routine release (after the first switch)

```bash
cd /root/vaidyaos_live
git -C ayur_backend pull --ff-only && git -C ayur_frontend pull --ff-only
cp ayur_backend/deploy/docker-compose.yml docker-compose.yml
docker compose build backend frontend          # old containers keep serving meanwhile
ayur_backend/deploy/backup-db.sh               # fresh backup before migrating
ayur_backend/deploy/migrate.sh                 # prisma migrate deploy (one-off container)
docker compose up -d backend frontend
curl -fsS http://127.0.0.1:5000/api/health
```

Backend and frontend must always be deployed together (they share request formats).

## One-time switch from the shared Postgres (vaidyaos_prod) to vaidya_db

Prepare while the old version keeps running:

1. `mkdir -p /srv/vaidyaos/{pgdata,backups,rollback} && chmod 700 /srv/vaidyaos`
2. Move the old untracked `Dockerfile`/`.dockerignore` out of both checkouts, then `git pull --ff-only` both.
3. `cp ayur_backend/deploy/docker-compose.yml docker-compose.yml` (keep the old one as `docker-compose.yml.pre-v2`).
4. Create `db.env` (chmod 600) with two random hex passwords (`openssl rand -hex 24`).
5. `docker compose up -d db` (only the database starts; the first start creates the
   `vaidyaos_app` login and the `vaidyaos` database).
6. Rehearse: `ayur_backend/deploy/copy-from-host-postgres.sh`, then
   `ayur_backend/deploy/migrate.sh first-time`, then start a test backend on the copy.
7. `docker compose build backend frontend`.
8. Save the old images for rollback (the nightly `docker system prune -af` would delete them):
   `docker tag vaidyaos_live_backend vaidyaos_rollback/backend:pre-v2`,
   `docker tag vaidyaos_live_frontend vaidyaos_rollback/frontend:pre-v2`, then
   `docker save vaidyaos_rollback/backend:pre-v2 vaidyaos_rollback/frontend:pre-v2 | gzip > /srv/vaidyaos/rollback/pre-v2-images.tar.gz`
   and write `docker-compose.rollback.yml` (old images, `ayur_backend/.env.pre-v2`, same ports).

Switch (a few minutes of downtime, at a quiet hour). `deploy/switch-from-shared-postgres.sh`
does all of this, with automatic recovery if a step fails:

1. `docker stop vaidya_backend` (no more writes to the old DB).
2. `ayur_backend/deploy/copy-from-host-postgres.sh` (fresh copy, row counts verified).
3. `ayur_backend/deploy/migrate.sh first-time`.
4. Back up `ayur_backend/.env` to `.env.pre-v2`, then write the production values above.
5. Add the two `proxy_set_header` lines to nginx, `nginx -t && systemctl reload nginx`.
6. `docker rm vaidya_backend vaidya_frontend && docker compose up -d`.
7. Check: `curl -fsS http://127.0.0.1:5000/api/health`, open the site, log in.
8. Install the nightly backup: `/etc/cron.d/vaidyaos-backup` (see `backup-db.sh` header).

**Rollback** (old database `vaidyaos_prod` is never modified by any of this):

```bash
cd /root/vaidyaos_live
docker rm -f vaidya_backend vaidya_frontend
gunzip -c /srv/vaidyaos/rollback/pre-v2-images.tar.gz | docker load   # if pruned
docker compose -f docker-compose.rollback.yml up -d                    # old code + old DB
```

Data entered after the switch lives only in `vaidya_db`; copy it back by hand if you roll back late.

After 2+ weeks without problems, the old copy can be retired (only with the owner's OK):
`DROP DATABASE vaidyaos_prod; DROP ROLE vaidya_user;` on the shared Postgres, and remove
`extra_hosts` from the compose file.

## Patient emails (optional)

Appointment emails go out through ZeptoMail (Zoho), and only for the clinics listed in
`MAIL_ORG_IDS`. Add to the backend `.env` (real values only on the server, never committed):

```
ZEPTOMAIL_TOKEN='<Send Mail token of the ZeptoMail Mail Agent>'
MAIL_FROM=<sender address verified in that Mail Agent>
MAIL_REPLY_TO=<clinic inbox>        # optional: where patients' replies go
MAIL_CC=<clinic inbox>              # optional, comma-separated: a copy of every email
MAIL_ORG_IDS=<organization id>      # comma-separated
```

Optional: `MAIL_FROM_NAME` (default: the clinic's name), `ZEPTOMAIL_API_URL` (default
`https://api.zeptomail.in/v1.1/email`). After `docker compose up -d backend` the log says
`Patient emails: on`. A clinic admin then switches emails on and pastes the meeting link in
Settings → Patient emails, where "Send test" checks the whole path. Emails wait in the
`EmailOutbox` table and are retried for a while if ZeptoMail is unreachable; Settings shows the
recent ones and their status.

## Backups and restore

Nightly dump: `/srv/vaidyaos/backups/daily/vaidyaos-<UTC time>.dump` (14 days, verified readable).
Copy them off the server regularly (they are the only copy if the disk dies).

Restore a dump into the live database (stop the backend first):

```bash
docker compose stop backend
docker exec vaidya_db psql -U postgres -d postgres -c "DROP DATABASE vaidyaos WITH (FORCE)" -c "CREATE DATABASE vaidyaos OWNER vaidyaos_app"
docker exec -i vaidya_db pg_restore -U postgres -d vaidyaos --no-owner --role=vaidyaos_app --exit-on-error < /srv/vaidyaos/backups/daily/<file>.dump
docker compose start backend
```

## Neon (old development database)

Laptops use Neon for development (`ayur_backend/.env`). Before deleting a Neon project,
save it with `deploy/archive-neon.sh` (read-only on Neon).
