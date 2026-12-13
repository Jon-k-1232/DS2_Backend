#!/usr/bin/env bash
# Run one command against a fresh copy of the gate seed.
set +x
set -uo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)" || exit 2
cd "$ROOT" || exit 2
source "$ROOT/scripts/release/gate-services.sh" || { echo "release gate: cannot load gate-services.sh" >&2; exit 2; }
(( $# )) || die "usage: $0 command [args...]"

export PATH="/opt/homebrew/opt/node@24/bin:/opt/homebrew/bin:/usr/local/bin:$PATH"
export DS2_ENV_FILE="${DS2_ENV_FILE:-.env.local}"
gate_prepare_environment
case "$DS2_ENV_FILE" in
   .env.local|.env.scenarios|.env.clean) ;;
   *) gate_validate_env_file "$DS2_ENV_FILE" ;;
esac
gate_start_disposable_services
unset PGPASSWORD
"$@"
