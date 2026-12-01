#!/usr/bin/env bash
# Builds the synthetic sandbox databases on the CI Postgres service (127.0.0.1:5433, user ds2).
# It reuses the repo's own build steps and adds no schema code of its own:
#   ds2_local      schema snapshot + forward migrations, the same files scripts/scenarios/reset.js
#                  applies. Fixture account 9001 is seeded by test/integration/_setup.js
#                  (test/fixtures/seed.sql) the first time a spec connects. No account 1 data;
#                  test/fixtures/foreign-account-seed.sql adds synthetic account 9002 as the
#                  "other tenant" the cross-account specs look for.
#   ds2_clean      test/scripts/helpers/pgHarness.js dropDb(): snapshot + migrations + clean-room seed.
#   ds2_scenarios  built by scripts/scenarios/reset.js; every scenario spec calls it itself, so
#                  this script only creates the empty database.
# Local only: refuses to run against anything but 127.0.0.1:5433.
set -euo pipefail
cd "$(dirname "$0")/../.."

export PGHOST=127.0.0.1 PGPORT=5433 PGUSER=ds2 PGPASSWORD=ds2local
SNAPSHOT=migrations/schema-snapshot-2026-09-22.sql

psql_run() { psql -X -v ON_ERROR_STOP=1 "$@"; }

for attempt in $(seq 1 30); do
   if psql_run -d postgres -c 'SELECT 1' >/dev/null 2>&1; then break; fi
   if [[ "$attempt" == 30 ]]; then echo "Postgres on 127.0.0.1:5433 never became ready." >&2; exit 1; fi
   sleep 2
done

create_db() {
   if [[ "$(psql_run -d postgres -tA -c "SELECT 1 FROM pg_database WHERE datname='$1'")" != "1" ]]; then
      psql_run -d postgres -c "CREATE DATABASE $1"
   fi
}

for db in ds2_local ds2_clean ds2_scenarios; do create_db "$db"; done

echo "== ds2_local: snapshot + forward migrations"
psql_run -d ds2_local -1 -c 'DROP SCHEMA public CASCADE; CREATE SCHEMA public;'
psql_run -d ds2_local -1 -q -f "$SNAPSHOT"
for file in $(ls migrations | grep -E '^[0-9]{3}\..*\.sql$' | sort); do
   if (( 10#${file:0:3} > 18 )); then
      psql_run -d ds2_local -1 -q -f "migrations/$file"
   fi
done

echo "== ds2_local: synthetic foreign tenant (account 9002) for the cross-account refusal specs"
psql_run -d ds2_local -q -f test/fixtures/foreign-account-seed.sql

echo "== ds2_clean: pgHarness rebuild (snapshot + migrations + clean-room seed)"
node -e "require('./test/scripts/helpers/pgHarness').dropDb('ds2_mig_test_ci_build')"

echo "== databases ready: ds2_local ds2_clean (ds2_scenarios is rebuilt by each scenario spec)"
