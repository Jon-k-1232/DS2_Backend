#!/usr/bin/env bash
# Runs the integration specs in test/integration one mocha process per spec, each with the
# env file it needs. Shared by CI and the local release gate so both use one mapping.
#
#   bash scripts/release/run-integration.sh ci    # skip the specs listed in test/integration/CI_EXCLUDED.md
#   bash scripts/release/run-integration.sh all   # every spec (local release gate)
#
# Env file mapping (see docs/platform/testing.md):
#   .env.scenarios  specs that require ./_scenario or ./_path-matrix (they reset ds2_scenarios themselves)
#   .env.clean      clean-room-regression.integration.spec.js (ds2_clean)
#   .env.local      everything else (ds2_local, fixture account 9001). test/setup.js moves the two
#                   account-provisioning specs onto ds2_clean by itself.
#
# RESULTS_DIR (optional) receives <spec>.json per spec and results.tsv. Exit code is 1 when any
# spec fails. A spec also fails when it ends with no passing test (everything skipped).
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"
echo "target: gate (loopback 127.0.0.1:$(sed -nE 's/^[[:space:]]*(export[[:space:]]+)?DB_DEV_PORT=["'\'']?([0-9]+).*/\2/p' .env.local 2>/dev/null | tail -n1 | grep . || echo 5433))"

MODE="${1:-}"
if [[ "$MODE" != "ci" && "$MODE" != "all" ]]; then
   echo "usage: $0 ci|all" >&2
   exit 2
fi
# A filtered run is not a CI or release-gate result: run mocha on the one spec directly instead.
if [[ -n "${SPEC_FILTER:-}" ]]; then
   echo "SPEC_FILTER is not allowed in mode $MODE (a partial run must never count as a gate result)." >&2
   exit 2
fi
RESULTS_DIR="${RESULTS_DIR:-$(mktemp -d)}"
mkdir -p "$RESULTS_DIR"
TSV="$RESULTS_DIR/results.tsv"
: > "$TSV"

spec_env_kind() { # $1 = spec path
   local base
   base="$(basename "$1")"
   if [[ "$base" == "clean-room-regression.integration.spec.js" ]]; then echo clean
   elif [[ "$base" =~ ^(scenario-|path-matrix-) ]] || grep -qE "require\([\"']\./_(scenario|path-matrix)[\"']\)" "$1"; then echo scenarios
   else echo local
   fi
}

excluded_specs() {
   grep -oE '^\| `[^`]+\.integration\.spec\.js`' test/integration/CI_EXCLUDED.md | sed -E 's/^\| `//; s/`$//'
}

EXCLUDED=""
if [[ "$MODE" == "ci" ]]; then
   EXCLUDED="$(excluded_specs)"
   for name in $EXCLUDED; do
      if [[ ! -f "test/integration/$name" ]]; then
         echo "CI_EXCLUDED.md lists $name but that spec does not exist." >&2
         exit 2
      fi
   done
fi

ran=0
failed=0
skipped=0
for spec in test/integration/*.integration.spec.js; do
   name="$(basename "$spec")"
   if [[ -n "$EXCLUDED" ]] && grep -qxF "$name" <<< "$EXCLUDED"; then
      skipped=$((skipped + 1))
      echo "--- skip (CI_EXCLUDED.md): $name"
      continue
   fi
   kind="$(spec_env_kind "$spec")"
   envfile=".env.$kind"
   result="$RESULTS_DIR/$name.json"
   rm -f "$result"
   echo
   echo "=== $name  [env: $envfile]"
   if [[ ! -f "$envfile" ]]; then
      echo "missing env file $envfile" >&2
      exit_code=2
   else
      DS2_ENV_FILE="$envfile" GATE_RESULT_FILE="$result" \
         node node_modules/mocha/bin/mocha --require test/setup.js "$spec" --exit --timeout 180000 --forbid-only --forbid-pending \
         --reporter "$ROOT/test/support/gate-reporter.js"
      exit_code=$?
   fi
   passing=0; failing=0; pending=0
   if [[ -f "$result" ]]; then
      read -r passing failing pending < <(sed -E 's/.*"passing":([0-9]+).*"failing":([0-9]+).*"pending":([0-9]+).*/\1 \2 \3/' "$result"; echo)
   fi
   # Anything unparsable (no result file, crash, corrupt JSON) counts as a failure.
   if [[ ! "$passing $failing $pending" =~ ^[0-9]+\ [0-9]+\ [0-9]+$ ]] || [[ ! -f "$result" ]]; then
      passing=0; failing=1; pending=0
   fi
   pass=1
   if [[ "$exit_code" -ne 0 || "$failing" -ne 0 || "$pending" -ne 0 || "$passing" -eq 0 ]]; then pass=0; failed=$((failed + 1)); fi
   ran=$((ran + 1))
   printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$name" "$kind" "$passing" "$failing" "$pending" "$exit_code" "$pass" >> "$TSV"
done

echo
echo "Integration summary ($MODE): $ran spec(s) run, $skipped skipped by CI_EXCLUDED.md, $failed failed"
printf '%-70s %-10s %7s %7s %7s  %s\n' SPEC ENV PASS FAIL PEND RESULT
while IFS=$'\t' read -r name kind passing failing pending exit_code pass; do
   printf '%-70s %-10s %7s %7s %7s  %s\n' "$name" "$kind" "$passing" "$failing" "$pending" "$([[ "$pass" == 1 ]] && echo ok || echo FAIL)"
done < "$TSV"
echo "results: $TSV"

if [[ "$ran" -eq 0 ]]; then echo "no integration specs ran" >&2; exit 1; fi
[[ "$failed" -eq 0 ]]
