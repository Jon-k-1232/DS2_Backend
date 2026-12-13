#!/usr/bin/env bash
# Shared by run-local-gate.sh and with-gate-services.sh.
die() { echo "release gate: $*" >&2; exit 2; }

# --- Refuse any env file that points at a non-local database (or S3) host ---------------------
# Never prints a value, only which key in which file is wrong.
env_value() { # $1 = file, $2 = key: the last assignment, quotes and inline comment removed
   local line v sq="'" dq='"'
   line="$(grep -E -- "^[[:space:]]*(export[[:space:]]+)?$2=" "$1" | tail -n1)" || true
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

gate_validate_env_file() {
   local f="$1" key value endpoint
   [[ -f "$f" ]] || die "missing $f (the local sandbox env file for this gate)."
   [[ -n "$(env_value "$f" DB_DEV_HOST)" ]] || die "$f does not set DB_DEV_HOST."
   for key in DB_HOST DB_DEV_HOST DB_PROD_HOST; do
      value="$(env_value "$f" "$key")"
      if [[ -n "$value" ]] && ! is_loopback "$value"; then die "$f: $key is not a loopback host. Refusing to run."; fi
   done
   endpoint="$(env_value "$f" S3_ENDPOINT)"
   [[ -n "$endpoint" ]] || die "$f does not set S3_ENDPOINT."
   is_loopback_url "$endpoint" || die "$f: S3_ENDPOINT is not a loopback http(s) URL. Refusing to run."
}

gate_prepare_environment() {
   local NODE_V f key value
   unset DS2_TEST_ALLOW_REMOTE_DB DATABASE_URL PGHOST PGHARNESS_HOST SPEC_FILTER DS2_GATE_EPHEMERAL
   # The billing calendar (and production) is America/Phoenix.
   export TZ=America/Phoenix

   NODE_V="$(node -v 2>/dev/null || true)"
   [[ "$NODE_V" == v24.* ]] || die "needs Node 24 but 'node -v' is '${NODE_V:-not found}'. Install node@24 (brew install node@24)."
   echo "node $NODE_V"

   for f in .env.local .env.scenarios .env.clean; do
      gate_validate_env_file "$f"
   done
   # The shell environment overrides env files (dotenv never overwrites), so check it too.
   for key in DB_HOST DB_DEV_HOST DB_PROD_HOST; do
      value="${!key:-}"
      if [[ -n "$value" ]] && ! is_loopback "$value"; then die "environment variable $key is not a loopback host. Refusing to run."; fi
   done
   if [[ -n "${S3_ENDPOINT:-}" ]] && ! is_loopback_url "$S3_ENDPOINT"; then die "environment variable S3_ENDPOINT is not a loopback http(s) URL. Refusing to run."; fi
}

gate_start_disposable_services() {
   # Signals must terminate the gate too. EXIT handles partial startup and preserves the status.
   trap 'trap "" INT TERM HUP; gate_services_down' EXIT
   trap 'exit 130' INT
   trap 'exit 143' TERM
   trap 'exit 129' HUP
   gate_services_up || die "could not start gate services."
}

# A PID can be reused. Only remove containers carrying this invocation's second label,
# including a container Docker created but failed to start (e.g. a port bind race).
gate_pg="ds2-gate-pg-$$"
gate_minio="ds2-gate-minio-$$"
gate_run="$$-$RANDOM-$RANDOM"
gate_starting=0

gate_services_down() {
   local name owner
   [[ "$gate_starting" == 1 ]] || return 0
   for name in "$gate_minio" "$gate_pg"; do
      owner="$(docker container inspect -f '{{ index .Config.Labels "ds2-gate-run" }}' "$name" 2>/dev/null)" || continue
      if [[ "$owner" == "$gate_run" ]]; then
         docker rm -f -v "$name" >/dev/null 2>&1 || true
      fi
   done
}

gate_check_port() {
   local listeners sockets
   # Include wildcard binds, which an address-specific lsof query can miss.
   sockets="$(lsof -nP -iTCP:"$1" -sTCP:LISTEN)" || [[ $? == 1 ]] || die "lsof failed checking port $1."
   listeners="$(awk -v port="$1" '
      $NF == "(LISTEN)" && ($(NF-1) == "127.0.0.1:" port || $(NF-1) == "*:" port) {
         print $1 " (PID " $2 ")"
      }' <<< "$sockets")" || die "could not check port $1."
   [[ -z "$listeners" ]] || die "127.0.0.1:$1 is in use by $listeners. Stop the listener or tunnel first."
}

# pg_restore continues after SQL errors. Require a matching summary and account for
# every diagnostic, including any TOC context, without printing seed data.
gate_known_restore_errors() {
   awk '
      NF == 0 { next }
      summary { exit 1 }
      /^pg_restore: while PROCESSING TOC:$/ { next }
      /^pg_restore: from TOC entry [0-9]+; [0-9]+ [0-9]+ FK CONSTRAINT public (ai_category_training_examples|ai_reviewer_corrections) / { next }
      /^pg_restore: error: could not execute query: ERROR: +insert or update on table "(ai_category_training_examples|ai_reviewer_corrections)" violates foreign key constraint "[^"]+"$/ {
         errors++
         next
      }
      errors && /^DETAIL: +Key .* is not present in table "[^"]+"\.$/ { next }
      errors && /^Command was: ALTER TABLE ONLY public\.(ai_category_training_examples|ai_reviewer_corrections)$/ { next }
      errors && /^ +ADD CONSTRAINT [^ ]+ FOREIGN KEY .* REFERENCES .*;$/ { next }
      /^pg_restore: warning: errors ignored on restore: [0-9]+$/ { summary = $NF; next }
      { exit 1 }
      END { if (!errors || errors != summary) exit 1 }
   '
}

gate_restore() {
   local db="$1" dump="$2" output status
   echo "Restoring $db"
   docker exec "$gate_pg" createdb -U ds2 "$db" || die "createdb failed for $db."
   output="$(docker exec -i "$gate_pg" pg_restore -U ds2 -d "$db" --no-owner --no-privileges < "$dump" 2>&1)"
   status=$?
   if [[ "$status" == 1 ]] && gate_known_restore_errors <<< "$output"; then
      echo "$db: accepted known AI table foreign-key warnings."
   elif [[ "$status" != 0 ]]; then
      die "pg_restore failed for $db (exit $status). Check $dump for unexpected restore errors."
   fi
}

gate_services_up() {
   local seed="${GATE_SEED_DIR:-$HOME/ds2-gate-seed}" endpoint=http://127.0.0.1:19000
   local image="${GATE_MINIO_IMAGE:-cgr.dev/chainguard/minio:latest}"
   local tool daemon db deadline rows pg_password access_key secret_key bucket clean_bucket scenarios_bucket
   for tool in docker aws lsof curl; do
      command -v "$tool" >/dev/null 2>&1 || die "needs $tool on PATH (Docker, AWS CLI v2, lsof and curl)."
   done
   [[ "$(aws --version 2>&1)" == aws-cli/2.* ]] || die "needs AWS CLI v2 on PATH."
   gate_check_port 5433
   gate_check_port 19000
   for db in ds2_local ds2_clean ds2_scenarios; do
      [[ -f "$seed/$db.dump" && -r "$seed/$db.dump" ]] || die "missing or unreadable seed dump: $seed/$db.dump"
   done
   [[ -d "$seed/minio" ]] || die "missing MinIO seed directory: $seed/minio"

   # A remote Docker context would publish the ports on another machine.
   daemon="$(docker context inspect --format '{{.Endpoints.docker.Host}}')" || die "cannot inspect the Docker context."
   [[ "$daemon" == unix://* || "$daemon" =~ ^tcp://(127\.0\.0\.1|localhost|\[::1\]):[0-9]+$ ]] \
      || die "select a local Docker context for the gate."

   pg_password="$(env_value .env.local DATABASE_PASSWORD)"
   access_key="$(env_value .env.local S3_ACCESS_KEY_ID)"
   secret_key="$(env_value .env.local S3_SECRET_ACCESS_KEY)"
   bucket="$(env_value .env.local S3_BUCKET_NAME)"
   clean_bucket="$(env_value .env.clean S3_BUCKET_NAME)"
   scenarios_bucket="$(env_value .env.scenarios S3_BUCKET_NAME)"
   [[ -n "$pg_password" ]] || die "missing DATABASE_PASSWORD in .env.local."
   [[ -n "$access_key" && -n "$secret_key" && -n "$bucket" ]] || die "missing S3_ACCESS_KEY_ID, S3_SECRET_ACCESS_KEY or S3_BUCKET_NAME in .env.local."

   gate_starting=1
   POSTGRES_PASSWORD="$pg_password" docker run -d --name "$gate_pg" --label ds2-gate=1 --label "ds2-gate-run=$gate_run" \
      -p 127.0.0.1:5433:5432 --shm-size 1g -e POSTGRES_USER=ds2 -e POSTGRES_PASSWORD postgres:17 \
      -c shared_buffers=1GB -c max_connections=300 -c fsync=off -c synchronous_commit=off -c full_page_writes=off \
      >/dev/null || die "could not start gate Postgres on 127.0.0.1:5433."
   # The image starts a temporary socket-only server during initdb. Wait for TCP.
   deadline=$((SECONDS + 90))
   until docker exec "$gate_pg" pg_isready -h 127.0.0.1 -U ds2 -d postgres >/dev/null 2>&1; do
      (( SECONDS < deadline )) || die "gate Postgres did not become ready within 90 seconds."
      sleep 1
   done
   for db in ds2_local ds2_clean ds2_scenarios; do
      gate_restore "$db" "$seed/$db.dump"
   done
   rows="$(docker exec "$gate_pg" psql -X -U ds2 -d ds2_local -Atqc 'SELECT count(*) FROM customer_transactions')" \
      || die "cannot count ds2_local.customer_transactions."
   [[ "$rows" =~ ^[0-9]+$ && "$rows" -gt 39000 ]] || die "ds2_local.customer_transactions must contain more than 39000 rows."

   MINIO_ROOT_USER="$access_key" MINIO_ROOT_PASSWORD="$secret_key" docker run -d --name "$gate_minio" \
      --label ds2-gate=1 --label "ds2-gate-run=$gate_run" -p 127.0.0.1:19000:9000 \
      -e MINIO_ROOT_USER -e MINIO_ROOT_PASSWORD "$image" server /data >/dev/null \
      || die "could not start gate MinIO on $endpoint."
   deadline=$((SECONDS + 90))
   until curl -q --noproxy '*' -fs --max-time 2 "$endpoint/minio/health/ready" >/dev/null; do
      (( SECONDS < deadline )) || die "gate MinIO did not become ready within 90 seconds."
      sleep 1
   done

   (
      unset AWS_PROFILE AWS_DEFAULT_PROFILE AWS_REGION AWS_SESSION_TOKEN AWS_SECURITY_TOKEN
      export AWS_ACCESS_KEY_ID="$access_key" AWS_SECRET_ACCESS_KEY="$secret_key" AWS_DEFAULT_REGION=us-east-1
      export AWS_CONFIG_FILE=/dev/null AWS_SHARED_CREDENTIALS_FILE=/dev/null AWS_EC2_METADATA_DISABLED=true
      export NO_PROXY=127.0.0.1 no_proxy=127.0.0.1
      aws --endpoint-url "$endpoint" s3 mb "s3://$bucket" || exit 1
      # Clean-room and scenario specs use separate, initially empty buckets, as in CI.
      if [[ -n "$clean_bucket" && "$clean_bucket" != "$bucket" ]]; then
         aws --endpoint-url "$endpoint" s3 mb "s3://$clean_bucket" || exit 1
      fi
      if [[ -n "$scenarios_bucket" && "$scenarios_bucket" != "$bucket" && "$scenarios_bucket" != "$clean_bucket" ]]; then
         aws --endpoint-url "$endpoint" s3 mb "s3://$scenarios_bucket" || exit 1
      fi
      aws --endpoint-url "$endpoint" s3 sync "$seed/minio/" "s3://$bucket/" --no-follow-symlinks --only-show-errors
   ) || die "could not create or seed the MinIO buckets on $endpoint."

   # libpq can use PGHOSTADDR even with an explicit -h. Keep every client on the published port.
   unset PGHOSTADDR PGSERVICE PGSERVICEFILE
   export DS2_GATE_EPHEMERAL=1 S3_ENDPOINT="$endpoint"
   export DB_DEV_HOST=127.0.0.1 DB_DEV_PORT=5433 PGHARNESS_PASSWORD="$pg_password"
}
