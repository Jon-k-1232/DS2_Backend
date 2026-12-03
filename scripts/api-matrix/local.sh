#!/usr/bin/env bash
# Read a trusted, current, schema-only DS2 pg_dump from stdin. All state belongs
# to this invocation, including the socket-only Postgres and its object buckets.
set -eu
set -o pipefail
root=$(cd "$(dirname "$0")/../.." && pwd)
if [[ -n ${PG_BIN:-} ]]; then export PATH="$PG_BIN:$PATH"; fi
store_tools="minio mc"
external=0
if [[ -n ${MATRIX_S3_ENDPOINT+x}${MATRIX_S3_ACCESS_KEY_ID+x}${MATRIX_S3_SECRET_ACCESS_KEY+x} ]]; then
  [[ -n ${MATRIX_S3_ENDPOINT:-} && -n ${MATRIX_S3_ACCESS_KEY_ID:-} && -n ${MATRIX_S3_SECRET_ACCESS_KEY:-} ]] || {
    echo 'External storage requires all three MATRIX_S3 settings.' >&2; exit 2;
  }
  external=1
  store_tools=""
fi
for tool in initdb pg_ctl pg_dump pg_restore createdb dropdb psql $store_tools node; do
  command -v "$tool" >/dev/null || { echo "Missing local executable: $tool" >&2; exit 2; }
done
[[ ${MATRIX_ACCOUNT_ID:-9001} == 9001 && ${MATRIX_FOREIGN_ACCOUNT_ID:-9002} == 9002 && ${NODE_ENV:-test} != production ]] || exit 2
export API_BASE=${API_BASE:-http://127.0.0.1:8003}
cd "$root"
port=$(node -e 'console.log(require("./scripts/api-matrix/run").target(process.env).port || 80)' </dev/null)
if [[ $external == 1 ]]; then
  blob_url=$(node -p 'require("./scripts/api-matrix/s3-bucket").endpoint(process.env.MATRIX_S3_ENDPOINT)' </dev/null) || exit 2
fi
scratch=$(mktemp -d /tmp/ds2-api-matrix.XXXXXXXX)
pg_started=0
blob_pid=
app_pid=
bucket_tool() {
  env -i PATH="$PATH" HOME="$scratch/home" DB_DEV_HOST="$scratch" S3_ENDPOINT="$blob_url" \
    S3_ACCESS_KEY_ID="$blob_user" S3_SECRET_ACCESS_KEY="$blob_pass" node "$root/scripts/api-matrix/s3-bucket.js" "$@"
}
cleanup() {
  local rc=$? failed=0
  trap - EXIT INT TERM
  for pid in "$app_pid" "$blob_pid"; do
    if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; wait "$pid" 2>/dev/null || true; fi
  done
  if [[ $external == 1 ]]; then
    for marker in "$scratch"/buckets/*; do
      [[ -f "$marker" ]] || continue
      case_id=${marker##*/}
      if [[ $case_id == main ]]; then
        bucket_tool empty-and-delete "$run_id" || failed=1
      else
        bucket_tool empty-and-delete "$run_id" "$case_id" || failed=1
      fi
    done
  fi
  if [[ $pg_started == 1 ]]; then pg_ctl -D "$scratch/pg" -m immediate -w stop >/dev/null || failed=1; fi
  if [[ $failed == 0 ]]; then rm -rf -- "$scratch" || failed=1; fi
  if [[ $failed == 1 ]]; then echo "Cleanup incomplete. Inspect $scratch" >&2; fi
  if [[ -n "${MATRIX_SESSION:-}" ]]; then
    node "$root/scripts/api-matrix/run.js" --record-cleanup "$failed" "$scratch" || rc=1
  fi
  if [[ $failed == 1 ]]; then rc=1; fi
  exit "$rc"
}
unset MATRIX_SESSION
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
# Do not inherit production connections, service profiles or proxies.
mkdir "$scratch/home"
export PGHOST="$scratch" PGPORT=5432 PGUSER=ds2 PGDATABASE=ds2_matrix
pg() { env -i PATH="$PATH" HOME="$scratch/home" PGHOST="$PGHOST" PGPORT="$PGPORT" PGUSER=ds2 PGDATABASE=ds2_matrix "$@"; }
pg initdb -D "$scratch/pg" -A trust -U ds2 -E UTF8 --no-locale >/dev/null
pg pg_ctl -D "$scratch/pg" -l "$scratch/pg.log" -o "-k $scratch -c listen_addresses='' -p 5432" -w start >/dev/null
pg_started=1
pg createdb ds2_matrix
sed '/SET (pg_attver=/d' | pg psql -Xq -v ON_ERROR_STOP=1 -f - >/dev/null
[[ $(pg psql -XAtc 'select count(*) from accounts') == 0 ]] || { echo 'Supply schema only.' >&2; exit 2; }
# Schema-only dumps omit the activation row used by audit history and archived records.
pg psql -Xq -v ON_ERROR_STOP=1 -c 'INSERT INTO audit_policy (singleton) VALUES (true) ON CONFLICT DO NOTHING'
for seed in seed foreign-account-seed; do pg psql -Xq -v ON_ERROR_STOP=1 -f "$root/test/fixtures/$seed.sql" >/dev/null; done
pg psql -Xq -v ON_ERROR_STOP=1 -f "$root/scripts/api-matrix/fixtures.sql" >/dev/null
MATRIX_SESSION=$(node -p 'require("crypto").randomUUID()')
export MATRIX_SESSION
signing=$(node -p 'require("crypto").randomBytes(32).toString("hex")')
if [[ $external == 1 ]]; then
  blob_user=$MATRIX_S3_ACCESS_KEY_ID
  blob_pass=$MATRIX_S3_SECRET_ACCESS_KEY
  run_id=$(node -p 'require("./scripts/api-matrix/run").runId(process.env)')
  mkdir "$scratch/buckets"
  bucket=$(bucket_tool create "$run_id")
else
  bucket=ds2-matrix
  blob_user=matrixlocal
  blob_port=${MATRIX_STORAGE_PORT:-19000}
  [[ "$blob_port" =~ ^[0-9]{1,5}$ ]] && ((10#$blob_port > 1024 && 10#$blob_port < 65535 && 10#$blob_port != port)) || exit 2
  blob_url="http://127.0.0.1:$blob_port"
  blob_pass=$(node -p 'require("crypto").randomBytes(24).toString("hex")')
  env -i PATH="$PATH" HOME="$scratch/home" MINIO_ROOT_USER=matrixlocal MINIO_ROOT_PASSWORD="$blob_pass" MINIO_BROWSER=off MINIO_UPDATE=off \
    minio server "$scratch/blobs" --address "127.0.0.1:$blob_port" --console-address "127.0.0.1:0" >"$scratch/minio.log" 2>&1 &
  blob_pid=$!
  client() { env -i PATH="$PATH" HOME="$scratch/home" mc --config-dir "$scratch/mc" "$@"; }
  for attempt in {1..80}; do
    kill -0 "$blob_pid" || exit 2
    if client alias set scratch "$blob_url" matrixlocal "$blob_pass" >/dev/null 2>&1; then break; fi
    sleep .25
  done
  client mb scratch/ds2-matrix >/dev/null
  prefix=$(node -p 'require("./src/endpoints/pendingPayments/pendingPayments-service").PAYMENTS_PENDING_PREFIX')
  printf '%s\n' '%PDF-1.4' '%%EOF' | client pipe "scratch/ds2-matrix/$prefix/matrix.pdf" >/dev/null
fi
(
  cd "$scratch"
  exec env -i PATH="$PATH" HOME="$scratch/home" TMPDIR="$scratch" NODE_ENV=test DB_DEV_HOST="$scratch" DB_DEV_PORT=5432 \
    DB_SSL_DISABLE=true DATABASE_NAME=ds2_matrix DATABASE_USER=ds2 JWT_SECRET="$signing" \
    MATRIX_EXTERNAL_STORE="$external" S3_ACCESS_KEY_ID="$blob_user" S3_SECRET_ACCESS_KEY="$blob_pass" S3_REGION=us-east-1 S3_BUCKET_NAME="$bucket" S3_ENDPOINT="$blob_url" \
    AWS_EC2_METADATA_DISABLED=true SEND_REAL_EMAIL=false RUN_SCHEDULED_AUTOMATIONS=false JWT_EXPIRATION=10m GOOGLE_WORKSPACE_DOMAIN=matrix.test TIME_TRACKER_AI_FEATURE_FLAG=test TIME_TRACKER_AI_TEST_ACCOUNT_IDS=9001 TEMPLATE_OWNER_ACCOUNT_ID=9001 DISABLE_RATE_LIMIT=true \
    MATRIX_SESSION="$MATRIX_SESSION" API_BASE="$API_BASE" node "$root/scripts/api-matrix/backend.js"
) >"$scratch/backend.log" 2>&1 &
app_pid=$!
# The readiness marker is only created by our child after it binds the port.
for attempt in {1..120}; do
  kill -0 "$app_pid" || { echo 'Disposable backend failed to start.' >&2; exit 2; }
  if [[ -f "$scratch/ready" ]]; then break; fi
  sleep .25
done
[[ -f "$scratch/ready" ]] || { echo 'Disposable backend startup timed out.' >&2; exit 2; }
MATRIX_SIGNING_KEY="$signing" node "$root/scripts/api-matrix/run.js"
