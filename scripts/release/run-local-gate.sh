#!/usr/bin/env bash
# Local release gate for the mac mini. Runs the unit suite and ALL integration specs
# (including the ones CI excludes because they need the production copy), each with the env file
# it needs, then writes release-gate/<sha>.json. Exit code is non-zero on any failure.
#
#   bash scripts/release/run-local-gate.sh
#
# Needs the sandbox env files .env.local, .env.scenarios and .env.clean (never committed), local
# Postgres on :5433 and local MinIO on :9000. The same spec -> env file mapping CI uses lives in
# scripts/release/run-integration.sh. See docs/platform/testing.md.
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

die() { echo "release gate: $*" >&2; exit 2; }

# --- Node 24 first on PATH (Node 26 makes template-versions.spec.js flake with ECONNRESET) ---
export PATH="/opt/homebrew/opt/node@24/bin:$PATH"
NODE_V="$(node -v 2>/dev/null || true)"
[[ "$NODE_V" == v24.* ]] || die "needs Node 24 but 'node -v' is '${NODE_V:-not found}'. Install node@24 (brew install node@24)."
echo "node $NODE_V"

# --- Refuse any env file that points at a non-local database (or S3) host ---------------------
# Never prints a value, only which key in which file is wrong.
env_value() { # $1 = file, $2 = key: the last assignment, quotes and inline comment removed
   local line v sq="'" dq='"'
   line="$(grep -E "^[[:space:]]*(export[[:space:]]+)?$2=" "$1" | tail -n1)" || true
   v="${line#*=}"
   v="${v%%[[:space:]]#*}"
   v="${v#"${v%%[![:space:]]*}"}"
   v="${v%"${v##*[![:space:]]}"}"
   v="${v#[$sq$dq]}"
   v="${v%[$sq$dq]}"
   printf '%s' "$v"
}
is_loopback() { [[ "$1" == "127.0.0.1" || "$1" == "localhost" || "$1" == "::1" || "$1" == "[::1]" ]]; }
url_host() {
   local h="${1#*://}"
   h="${h%%/*}"
   if [[ "$h" == \[* ]]; then h="${h%%]*}]"; else h="${h%%:*}"; fi
   printf '%s' "$h"
}

for f in .env.local .env.scenarios .env.clean; do
   [[ -f "$f" ]] || die "missing $f (the local sandbox env file for this gate)."
   [[ -n "$(env_value "$f" DB_DEV_HOST)" ]] || die "$f does not set DB_DEV_HOST."
   for key in DB_HOST DB_DEV_HOST DB_PROD_HOST; do
      value="$(env_value "$f" "$key")"
      if [[ -n "$value" ]] && ! is_loopback "$value"; then die "$f: $key is not a loopback host. Refusing to run."; fi
   done
   endpoint="$(env_value "$f" S3_ENDPOINT)"
   if [[ -n "$endpoint" ]] && ! is_loopback "$(url_host "$endpoint")"; then die "$f: S3_ENDPOINT is not a loopback host. Refusing to run."; fi
done
# The shell environment overrides env files (dotenv never overwrites), so check it too.
for key in DB_HOST DB_DEV_HOST DB_PROD_HOST; do
   value="${!key:-}"
   if [[ -n "$value" ]] && ! is_loopback "$value"; then die "environment variable $key is not a loopback host. Refusing to run."; fi
done

# --- Preconditions ----------------------------------------------------------------------------
if command -v pg_isready >/dev/null 2>&1; then
   PG_PORT="$(env_value .env.local DB_DEV_PORT)"
   pg_isready -q -h 127.0.0.1 -p "${PG_PORT:-5433}" || die "sandbox Postgres is not reachable on 127.0.0.1; DB-backed specs would skip silently."
fi
[[ -d node_modules ]] || die "node_modules is missing; run npm ci first."
SHA="$(git rev-parse HEAD)"
BRANCH="$(git rev-parse --abbrev-ref HEAD)"
[[ -z "$(git status --porcelain)" ]] || die "working tree has uncommitted changes; the record is for commit $SHA, so commit or stash first."

RUN_DIR="$(mktemp -d)"
OUT_DIR="${RELEASE_GATE_DIR:-$ROOT/release-gate}"
OUT="$OUT_DIR/$SHA.json"
echo "gate for $SHA ($BRANCH); working files in $RUN_DIR"

# --- Unit suite (same command CI runs; uses .env.local automatically when present) ------------
echo
echo "##### unit suite"
GATE_RESULT_FILE="$RUN_DIR/unit.json" npm run test:unit -- --reporter "$ROOT/test/support/gate-reporter.js"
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
