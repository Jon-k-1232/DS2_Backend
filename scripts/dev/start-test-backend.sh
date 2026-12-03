#!/usr/bin/env bash
# Starts the backend against one local test target. See docs/platform/test-targets.md.
#
#   bash scripts/dev/start-test-backend.sh gate   [port]   # .env.local, loopback Postgres + MinIO
#   bash scripts/dev/start-test-backend.sh shared [port]   # .env.shared, the shared LAN test host
#
# port defaults to 8003. The target is resolved and validated by scripts/dev/test-target.js, which prints a
# one-line banner (never passwords). Outbound email, scheduled automations, AWS credentials and rate limits are
# forced off in the environment, which beats the env file (dotenv never overwrites). Refuses a port that is already
# listening or that a local cloudflared tunnel publishes (ALLOW_PUBLISHED_PORT=1 overrides the tunnel check only).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
cd "$ROOT"

die() { echo "start-test-backend: $*" >&2; exit 2; }

# Never next to a production env file.
if [[ -n "${DS2_ENV_FILE:-}" && "${DS2_ENV_FILE##*/}" == .env.prod* ]]; then
   die "DS2_ENV_FILE points at a production env file. Refusing to start."
fi

TARGET="${1:-}"
PORT="${2:-8003}"
[[ "$PORT" =~ ^[0-9]{1,5}$ ]] && (( 10#$PORT >= 1 && 10#$PORT <= 65535 )) || die "port must be a number from 1 to 65535."
PORT=$((10#$PORT))

# Forced settings (environment beats the env file).
export SEND_REAL_EMAIL=false
export RUN_SCHEDULED_AUTOMATIONS=false
export AWS_PROFILE=ds2-sandbox-no-aws
export DISABLE_RATE_LIMIT=true
export NODE_PORT_DEV="$PORT"
# Environment AWS credentials would beat AWS_PROFILE in the SDK credential chain.
unset AWS_ACCESS_KEY_ID AWS_SECRET_ACCESS_KEY AWS_SESSION_TOKEN

# Validates the target (including the caller's environment overrides); exits 2 with the reason when refused.
ENV_FILE="$(node scripts/dev/test-target.js "$TARGET" --env-file)" || exit 2
node scripts/dev/test-target.js "$TARGET" || exit 2
if [[ "$TARGET" == shared && "$(uname)" == Darwin ]]; then
   echo "keep this session open: macOS blocks LAN connections for detached processes (EHOSTUNREACH)"
fi

# Refuses a port that is already listening, or one a local cloudflared tunnel publishes (override: ALLOW_PUBLISHED_PORT=1).
node scripts/dev/test-target.js --check-port "$PORT" || exit 2

export PATH="/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
NODE_V="$(node -v 2>/dev/null || true)"
[[ "$NODE_V" == v24.* ]] || die "needs Node 24 but 'node -v' is '${NODE_V:-not found}'."

echo "backend: port $PORT, env file ${ENV_FILE##*/}, SEND_REAL_EMAIL=false RUN_SCHEDULED_AUTOMATIONS=false DISABLE_RATE_LIMIT=true AWS_PROFILE=$AWS_PROFILE"
exec node -r dotenv/config src/server.js dotenv_config_path="$ENV_FILE"
