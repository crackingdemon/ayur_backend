#!/bin/sh
# Runs ONCE, when the postgres container creates its data folder for the first time.
# Creates the VaidyaOS app login (NOT a superuser) and the database it owns.
set -eu
: "${APP_DB_PASSWORD:?APP_DB_PASSWORD must be set in db.env}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname postgres -v app_pw="$APP_DB_PASSWORD" <<'SQL'
CREATE ROLE vaidyaos_app LOGIN PASSWORD :'app_pw';
CREATE DATABASE vaidyaos OWNER vaidyaos_app;
REVOKE ALL ON DATABASE vaidyaos FROM PUBLIC;
SQL
