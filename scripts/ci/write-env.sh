#!/usr/bin/env bash
# Writes .env.local, .env.scenarios and .env.clean for GitHub Actions from FAKE values.
# Everything here points at the throwaway Postgres/MinIO service containers on loopback.
# There are no real credentials: the DB user/password are the public sandbox pair already
# hard-coded in test/scripts/helpers/pgHarness.js, and the MinIO keys exist only inside the job.
#
# The MinIO credentials below must match the MINIO_ROOT_* values in .github/workflows/ci.yml.
#
# Refuses to overwrite an existing env file unless it runs in GitHub Actions, so it can never
# clobber a developer's real sandbox files.
set -euo pipefail
cd "$(dirname "$0")/../.."

if [[ "${GITHUB_ACTIONS:-}" != "true" ]]; then
   for f in .env.local .env.scenarios .env.clean; do
      if [[ -e "$f" ]]; then
         echo "write-env: $f already exists and this is not GitHub Actions; refusing to overwrite." >&2
         exit 1
      fi
   done
fi

write_env() { # $1 = file, $2 = database, $3 = bucket
   cat > "$1" <<EOF
NODE_ENV=development
JWT_SECRET=ci-fake-jwt-secret-not-a-secret-0123456789
JWT_EXPIRATION=11h
GOOGLE_CLIENT_ID=ci-fake-client-id.apps.googleusercontent.com
GOOGLE_WORKSPACE_DOMAIN=ci-workspace.example.test
DB_DEV_HOST=127.0.0.1
DB_DEV_PORT=5433
DATABASE_USER=ds2
DATABASE_PASSWORD=ds2local
DATABASE_NAME=$2
DB_SSL_DISABLE=true
SEND_REAL_EMAIL=false
FROM_EMAIL=ci-sender@example.test
AWS_REGION=us-east-1
RUN_SCHEDULED_AUTOMATIONS=false
S3_REGION=us-east-1
S3_ENDPOINT=http://127.0.0.1:9000
S3_BUCKET_NAME=$3
S3_ACCESS_KEY_ID=ds2ci-fake-key
S3_SECRET_ACCESS_KEY=ds2ci-fake-secret
BILLING_TIMEZONE=America/Phoenix
EOF
}

write_env .env.local ds2_local ds2-local
write_env .env.scenarios ds2_scenarios ds2-scenarios
write_env .env.clean ds2_clean ds2-clean
echo "write-env: wrote .env.local, .env.scenarios, .env.clean (fake CI values)."
