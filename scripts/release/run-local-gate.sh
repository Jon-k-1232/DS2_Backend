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

die() { echo "release gate: $*" >&2; exit 2; }

# Nothing from the caller's shell may redirect the gate to other databases, env files or a subset.
unset DS2_ENV_FILE DS2_TEST_ALLOW_REMOTE_DB DATABASE_URL PGHOST PGHARNESS_HOST SPEC_FILTER
# The billing calendar (and production) is America/Phoenix.
export TZ=America/Phoenix

# --- Node 24 first on PATH (Node 26 makes template-versions.spec.js flake with ECONNRESET) ---
export PATH="/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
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
# True only for an http(s) URL whose host is exactly loopback (Node's URL parser, so userinfo
# like http://127.0.0.1:9000@elsewhere resolves to the real host).
is_loopback_url() {
   node -e 'try { const u = new URL(process.argv[1]); process.exit(["http:","https:"].includes(u.protocol) && ["127.0.0.1","localhost","[::1]"].includes(u.hostname) ? 0 : 1) } catch (e) { process.exit(1) }' "$1"
}

for f in .env.local .env.scenarios .env.clean; do
   [[ -f "$f" ]] || die "missing $f (the local sandbox env file for this gate)."
   [[ -n "$(env_value "$f" DB_DEV_HOST)" ]] || die "$f does not set DB_DEV_HOST."
   for key in DB_HOST DB_DEV_HOST DB_PROD_HOST; do
      value="$(env_value "$f" "$key")"
      if [[ -n "$value" ]] && ! is_loopback "$value"; then die "$f: $key is not a loopback host. Refusing to run."; fi
   done
   endpoint="$(env_value "$f" S3_ENDPOINT)"
   [[ -n "$endpoint" ]] || die "$f does not set S3_ENDPOINT."
   is_loopback_url "$endpoint" || die "$f: S3_ENDPOINT is not a loopback http(s) URL. Refusing to run."
done
# The shell environment overrides env files (dotenv never overwrites), so check it too.
for key in DB_HOST DB_DEV_HOST DB_PROD_HOST; do
   value="${!key:-}"
   if [[ -n "$value" ]] && ! is_loopback "$value"; then die "environment variable $key is not a loopback host. Refusing to run."; fi
done
if [[ -n "${S3_ENDPOINT:-}" ]] && ! is_loopback_url "$S3_ENDPOINT"; then die "environment variable S3_ENDPOINT is not a loopback http(s) URL. Refusing to run."; fi

unset DS2_GATE_EPHEMERAL
if [[ "${GATE_USE_EXISTING_SERVICES:-}" != 1 ]]; then
   source "$ROOT/scripts/release/gate-services.sh" || die "cannot load gate-services.sh"
   # Signals must terminate the gate too. EXIT handles partial startup and preserves the status.
   trap 'trap "" INT TERM HUP; gate_services_down' EXIT
   trap 'exit 130' INT
   trap 'exit 143' TERM
   trap 'exit 129' HUP
   gate_services_up || die "could not start gate services."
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
