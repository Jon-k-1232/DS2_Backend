#!/usr/bin/env bash
# Pre-deploy check for the orchestrator. A deploy needs BOTH gates green:
#   (a) the newest GitHub Actions run of every check name for the backend SHA and the frontend SHA concluded success, none missing
#   (b) the local release gate record release-gate/<backend sha>.json exists and passed
#
#   bash scripts/release/check-gate.sh <backend_sha> <frontend_sha>
#
# Prints a PASS/FAIL table and exits non-zero on FAIL. Needs a signed-in `gh`, or else curl (both repos are
# public, so the public GitHub REST API is read without credentials; see lib-checks.sh), and node.
#
# Optional env:
#   BACKEND_REQUIRED_CHECKS   comma list of EXTRA check names that must also exist. unit, integration-synthetic and
#                             drift are always required; this can only add to them, never replace them.
#   FRONTEND_REQUIRED_CHECKS  comma list of check names that must exist (default: none, so only "at least one
#                             check run exists and all of them succeeded"; set it once the frontend CI job names are fixed)
#   RELEASE_GATE_DIR          where run-local-gate.sh wrote its records (default: <repo>/release-gate)
set -uo pipefail
# A caller's CDPATH must not make the cd below land in a same-named directory of another checkout.
unset CDPATH
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"

BACKEND_REPO="Jon-k-1232/DS2_Backend"
FRONTEND_REPO="Jon-k-1232/DS2_Frontend"
BACKEND_REQUIRED="unit,integration-synthetic,drift${BACKEND_REQUIRED_CHECKS:+,$BACKEND_REQUIRED_CHECKS}"
FRONTEND_REQUIRED="${FRONTEND_REQUIRED_CHECKS:-unit,build,e2e-lint}"
GATE_DIR="${RELEASE_GATE_DIR:-$ROOT/release-gate}"
source "$ROOT/scripts/release/lib-checks.sh"

if [[ $# -ne 2 || ! "$1" =~ ^[0-9a-fA-F]{7,40}$ || ! "$2" =~ ^[0-9a-fA-F]{7,40}$ ]]; then
   echo "usage: $0 <backend_sha> <frontend_sha>" >&2
   exit 2
fi
BACKEND_SHA="$1"
FRONTEND_SHA="$2"

ROWS=()
FAILED=0
add_row() { # $1 = gate, $2 = item, $3 = detail, $4 = PASS|FAIL
   ROWS+=("$(printf '%-30s %-28s %-34s %s' "$1" "$2" "$3" "$4")")
   if [[ "$4" != "PASS" ]]; then FAILED=1; fi
}

# A signed-in gh is used when there is one; otherwise the public GitHub API is read with curl (lib-checks.sh).
select_github_api
if [[ "$GITHUB_API" == none ]]; then
   add_row "tooling" "github client" "no signed-in gh and no curl" FAIL
fi

# Resolve a possibly short SHA to the full one, or print nothing and return non-zero. The lookup must SUCCEED:
# output printed by a call that then failed (a curl that exits non-zero after a valid body) is not trusted.
full_sha() {
   local out want
   # Lower-case hex digits in bash itself (bash 3.2 has no ${var,,}; no dependency on tr being on PATH).
   want="$2"; want="${want//A/a}"; want="${want//B/b}"; want="${want//C/c}"; want="${want//D/d}"; want="${want//E/e}"; want="${want//F/f}"
   out="$(github_full_sha "$1" "$2" 2>/dev/null)" || return 1
   [[ "$out" =~ ^[0-9a-f]{40}$ ]] || return 1
   # The resolved sha must be the commit that was asked for (a full sha must come back equal), not any other commit.
   [[ "${out:0:${#want}}" == "$want" ]] || return 1
   printf '%s\n' "$out"
}

# (a) GitHub Actions check runs for one repo + SHA. Sets RESOLVED_FULL to the full sha it resolved (empty when
# the lookup failed), so callers reuse it instead of looking the commit up again.
RESOLVED_FULL=""
check_actions() { # $1 = repo, $2 = sha, $3 = comma list of required check names
   local repo="$1" sha="$2" required="$3" full raw seen=""
   local label="actions $repo"
   RESOLVED_FULL=""
   full="$(full_sha "$repo" "$sha")" || full=""
   if [[ -z "$full" ]]; then
      add_row "$label" "${sha:0:12}" "commit not found / API call failed" FAIL
      return
   fi
   RESOLVED_FULL="$full"
   # Newest run per check name decides (lib-checks.sh), so a cancelled duplicate run does not block a green commit.
   if ! raw="$(newest_check_runs "$repo" "$full")"; then
      add_row "$label" "${full:0:12}" "check-runs request failed" FAIL
      return
   fi
   if [[ -z "$raw" ]]; then
      add_row "$label" "${full:0:12}" "no GitHub Actions check runs" FAIL
      return
   fi
   local name status conclusion
   while IFS=$'\t' read -r name status conclusion; do
      seen+="$name"$'\n'
      if check_run_ok "$status" "$conclusion"; then
         add_row "$label" "$name" "completed / success" PASS
      else
         add_row "$label" "$name" "$status / $conclusion" FAIL
      fi
   done <<< "$raw"
   # Guarded because bash 3.2 (macOS /bin/bash) errors on an empty array under `set -u`.
   if [[ -n "$required" ]]; then
      local want
      IFS=',' read -ra wanted <<< "$required"
      for want in "${wanted[@]}"; do
         [[ -n "$want" ]] || continue
         if ! grep -qxF "$want" <<< "$seen"; then add_row "$label" "$want" "required check missing" FAIL; fi
      done
   fi
}

# (b) Local release gate record for the backend SHA.
check_local_gate() { # $1 = backend sha
   local full="$1" file summary rec_sha overall passed total
   file="$GATE_DIR/$full.json"
   if [[ ! -f "$file" ]]; then
      add_row "local gate" "release-gate/${full:0:12}.json" "record missing (run run-local-gate.sh)" FAIL
      return
   fi
   if ! summary="$(node -e '
      const r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8"));
      console.log([r.sha, r.overall_pass === true, r.integration.totals.specs_passed, r.integration.totals.specs].join("\t"));
   ' "$file" 2>&1)"; then
      add_row "local gate" "release-gate/${full:0:12}.json" "record unreadable" FAIL
      return
   fi
   IFS=$'\t' read -r rec_sha overall passed total <<< "$summary"
   if [[ "$rec_sha" != "$full" ]]; then
      add_row "local gate" "release-gate/${full:0:12}.json" "record is for another sha" FAIL
   elif [[ "$overall" != "true" ]]; then
      add_row "local gate" "release-gate/${full:0:12}.json" "overall_pass=false ($passed/$total specs)" FAIL
   else
      add_row "local gate" "release-gate/${full:0:12}.json" "overall_pass=true ($passed/$total specs)" PASS
   fi
}

if [[ "$GITHUB_API" != none ]]; then
   check_actions "$BACKEND_REPO" "$BACKEND_SHA" "$BACKEND_REQUIRED"
   # The record is read for the sha the backend lookup above resolved, not for a second lookup.
   BACKEND_FULL="$RESOLVED_FULL"
   check_actions "$FRONTEND_REPO" "$FRONTEND_SHA" "$FRONTEND_REQUIRED"
else
   BACKEND_FULL=""
fi
if [[ -n "$BACKEND_FULL" ]]; then
   check_local_gate "$BACKEND_FULL"
else
   add_row "local gate" "release-gate/<sha>.json" "backend sha could not be resolved" FAIL
fi

echo
printf '%-30s %-28s %-34s %s\n' GATE ITEM DETAIL RESULT
printf '%-30s %-28s %-34s %s\n' ------------------------------ ---------------------------- ---------------------------------- ------
printf '%s\n' "${ROWS[@]}"
echo
if [[ "$FAILED" -eq 0 ]]; then
   echo "GATE: PASS  (backend ${BACKEND_FULL:0:12}, frontend ${FRONTEND_SHA:0:12})"
   exit 0
fi
echo "GATE: FAIL  Do not deploy."
exit 1
