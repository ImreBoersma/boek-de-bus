#!/usr/bin/env bash
#
# Runs the Postgres integration tests against a throwaway local database.
#
#   bun run db:test
#
# Starts a Postgres cluster in a temp directory, applies schema.sql to it, runs
# the suite, and tears the whole thing down again. Nothing outside the temp
# directory is touched, and no existing database is read or written — the tests
# empty every table, so they must never be pointed at anything real.
#
# Requires a local Postgres (`brew install postgresql@16`). If one is not on
# PATH the script says so and exits 0, so it can sit in a pipeline that also
# runs on machines without it.

set -euo pipefail

if ! command -v initdb >/dev/null 2>&1; then
  for candidate in /opt/homebrew/opt/postgresql@1*/bin /usr/local/opt/postgresql@1*/bin; do
    [ -d "$candidate" ] && PATH="$candidate:$PATH"
  done
fi

if ! command -v initdb >/dev/null 2>&1; then
  echo "No local Postgres found — skipping the integration tests."
  echo "Install one with:  brew install postgresql@16"
  exit 0
fi

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
WORK="$(mktemp -d)"
DATA="$WORK/data"
SOCK="$WORK/sock"
PORT="${PGPORT_OVERRIDE:-55433}"

cleanup() {
  pg_ctl -D "$DATA" -m immediate stop >/dev/null 2>&1 || true
  rm -rf "$WORK"
}
trap cleanup EXIT

mkdir -p "$SOCK"
echo "Starting a throwaway Postgres in $WORK …"
initdb -D "$DATA" -U postgres --auth=trust >/dev/null

# Unix socket only, on a non-default port: nothing else can reach it, and it
# cannot collide with a Postgres the developer is already running.
pg_ctl -D "$DATA" -o "-p $PORT -k $SOCK -c listen_addresses=" -w start >/dev/null

createdb -h "$SOCK" -p "$PORT" -U postgres boek_de_bus_test
URL="postgresql://postgres@localhost:$PORT/boek_de_bus_test?host=$SOCK"

echo "Applying schema.sql …"
cd "$ROOT"
DATABASE_URL="$URL" bun run scripts/migrate.ts

echo
echo "Running the repository contract against Postgres …"
TEST_DATABASE_URL="$URL" bun test src/lib/db/postgres.test.ts "$@"
