#!/usr/bin/env bash
# Local release gate for the mac mini. Runs the unit suite and ALL integration specs
# (including the ones CI excludes because they need the production copy), each with the env file
# it needs, then writes release-gate/<sha>.json. Exit code is non-zero on any failure.
#
#   bash scripts/release/run-local-gate.sh
#
# Needs the sandbox env files .env.local, .env.scenarios and .env.clean (never committed), Docker
# and a local seed. The same spec -> env file mapping CI uses lives in
# scripts/release/run-integration.sh. See docs/platform/testing.md.
set +x # Never trace sandbox credentials, even under bash -x.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
echo "target: gate (loopback 127.0.0.1:$(sed -nE 's/^[[:space:]]*(export[[:space:]]+)?DB_DEV_PORT=["'\'']?([0-9]+).*/\2/p' .env.local 2>/dev/null | tail -n1 | grep . || echo 5433))"

source "$ROOT/scripts/release/gate-services.sh" || { echo "release gate: cannot load gate-services.sh" >&2; exit 2; }
# Nothing from the caller's shell may redirect the gate to other databases, env files or a subset.
unset DS2_ENV_FILE
# --- Node 24 first on PATH (Node 26 makes template-versions.spec.js flake with ECONNRESET) ---
export PATH="/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
gate_prepare_environment
if [[ "${GATE_USE_EXISTING_SERVICES:-}" != 1 ]]; then
   gate_start_disposable_services
fi

# --- Preconditions ----------------------------------------------------------------------------
# The DB-backed unit specs (test/scripts/migration-*.spec.js) skip themselves without these
# databases, so check them unconditionally instead of letting the gate pass with skips.
command -v psql >/dev/null 2>&1 || die "psql is not on PATH; the DB-backed specs would skip silently."
PG_PORT="$(env_value .env.local DB_DEV_PORT)"
if [[ "${DS2_GATE_EPHEMERAL:-}" == 1 ]]; then
   PG_PORT=5433
   export PGPASSWORD="$PGHARNESS_PASSWORD"
fi
for db in ds2_local ds2_clean; do
   PGCONNECT_TIMEOUT=5 psql -h 127.0.0.1 -p "${PG_PORT:-5433}" -U ds2 -d "$db" -Atqc 'SELECT 1' >/dev/null 2>&1 \
      || die "cannot query $db on 127.0.0.1:${PG_PORT:-5433}; the DB-backed specs would skip silently."
done
if [[ "${DS2_GATE_EPHEMERAL:-}" == 1 ]]; then unset PGPASSWORD; fi
[[ -d node_modules ]] || die "node_modules is missing; run npm ci first."
SHA="$(git rev-parse --verify HEAD)" || die "git rev-parse HEAD failed."
BRANCH="$(git rev-parse --abbrev-ref HEAD)" || die "git rev-parse --abbrev-ref HEAD failed."
DIRTY="$(git status --porcelain)" || die "git status failed."
[[ -z "$DIRTY" ]] || die "working tree has uncommitted changes; the record is for commit $SHA, so commit or stash first."

RUN_DIR="$(mktemp -d)"
OUT_DIR="${RELEASE_GATE_DIR:-$ROOT/release-gate}"
OUT="$OUT_DIR/$SHA.json"
echo "gate for $SHA ($BRANCH); working files in $RUN_DIR"

# --- Unit suite (same command CI runs; uses .env.local automatically when present) ------------
echo
echo "##### unit suite"
DS2_ENV_FILE=.env.local GATE_RESULT_FILE="$RUN_DIR/unit.json" npm run test:unit -- --reporter "$ROOT/test/support/gate-reporter.js"
UNIT_EXIT=$?

# --- Every integration spec -------------------------------------------------------------------
echo
echo "##### integration specs (all, including the CI-excluded ones)"
RESULTS_DIR="$RUN_DIR/integration" bash scripts/release/run-integration.sh all
INTEGRATION_EXIT=$?

echo
node scripts/release/build-gate-record.js "$OUT" "$SHA" "$BRANCH" "$RUN_DIR/unit.json" "$UNIT_EXIT" "$RUN_DIR/integration/results.tsv"
RECORD_EXIT=$?

echo "exit codes: unit=$UNIT_EXIT integration=$INTEGRATION_EXIT record=$RECORD_EXIT"
if [[ "$UNIT_EXIT" -ne 0 || "$INTEGRATION_EXIT" -ne 0 || "$RECORD_EXIT" -ne 0 ]]; then
   echo "RELEASE GATE: FAIL ($OUT)"
   exit 1
fi
echo "RELEASE GATE: PASS ($OUT)"
