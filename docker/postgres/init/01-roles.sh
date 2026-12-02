#!/bin/sh
# Runs once, when the Postgres data volume is first initialised (development only).
#
# Creates:
#   awardwise_app   least-privilege application login role (NOSUPERUSER, NOBYPASSRLS)
#   awardwise_test  database used by the integration test suite
#
# The schema owner is the POSTGRES_USER superuser in development. Production
# uses a dedicated non-superuser owner role; see docs/operations/database.md.
set -eu

: "${AWARDWISE_APP_PASSWORD:?AWARDWISE_APP_PASSWORD must be set}"

psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$POSTGRES_DB" \
  -v app_password="$AWARDWISE_APP_PASSWORD" <<'SQL'
CREATE ROLE awardwise_app LOGIN NOSUPERUSER NOCREATEDB NOCREATEROLE NOBYPASSRLS NOINHERIT
  PASSWORD :'app_password';
CREATE DATABASE awardwise_test;
SQL

for db in "$POSTGRES_DB" awardwise_test; do
  psql -v ON_ERROR_STOP=1 --username "$POSTGRES_USER" --dbname "$db" <<SQL
REVOKE ALL ON DATABASE "$db" FROM PUBLIC;
GRANT CONNECT, TEMPORARY ON DATABASE "$db" TO awardwise_app;
REVOKE CREATE ON SCHEMA public FROM PUBLIC;
SQL
done
