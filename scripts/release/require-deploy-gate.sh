#!/usr/bin/env bash
# Deploy gate. deploy.sh runs this before it touches AWS or docker; it exits 0 only when ALL hold for the
# exact commit being built, otherwise it prints one line per failed condition and exits 1:
#   (0) with --sha <40-hex>: HEAD equals that sha (without it, the gate is for whatever HEAD is)
#   (a) the working tree is clean at check time (tracked and untracked; gitignored files do not count)
#   (b) the sha exists on GitHub (Jon-k-1232/DS2_Backend) and the NEWEST GitHub Actions run of every required
#       check name on it is completed / success (rule shared with check-gate.sh in lib-checks.sh)
#   (c) the local release gate record $RELEASE_GATE_DIR/<sha>.json exists, is for that sha and has overall_pass true
# The gate checks; it does not build. deploy.sh builds from `git archive` of the gated sha, so edits made after
# the check and gitignored files never reach the image.
#
#   bash scripts/release/require-deploy-gate.sh [--sha <full 40-hex sha>]
#
# Needs node and either a signed-in `gh` or curl (without a signed-in gh the public GitHub REST API is read
# with curl, see lib-checks.sh). There is no bypass flag, and no environment variable can drop a required check.
# Optional env:
#   BACKEND_REQUIRED_CHECKS   comma list of EXTRA check names that must also have passed. unit, integration-synthetic
#                             and drift are always required; this can only add to them, never replace them.
#   RELEASE_GATE_DIR          where run-local-gate.sh wrote its records (default: <repo>/release-gate)
# Works under macOS /bin/bash 3.2 (no empty-array expansion under set -u).
set -uo pipefail

# A caller's environment must not point the checks at another checkout or change what git sees: CDPATH can make
# the `cd` below land in a same-named directory elsewhere, GIT_DIR and friends point git at another repository,
# and replace refs make git read a different commit or tree than the one whose sha was checked.
unset CDPATH GIT_DIR GIT_WORK_TREE GIT_INDEX_FILE
export GIT_NO_REPLACE_OBJECTS=1

src="${BASH_SOURCE[0]}"
if [[ "$src" == */* ]]; then SCRIPT_DIR="$(cd "${src%/*}" && pwd)"; else SCRIPT_DIR="$(pwd)"; fi
ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
source "$SCRIPT_DIR/lib-checks.sh"

REPO="Jon-k-1232/DS2_Backend"
REQUIRED="unit,integration-synthetic,drift${BACKEND_REQUIRED_CHECKS:+,$BACKEND_REQUIRED_CHECKS}"
GATE_DIR="${RELEASE_GATE_DIR:-$ROOT/release-gate}"

FAILED=0
fail() { echo "FAIL: $*" >&2; FAILED=$((FAILED + 1)); }

WANT_SHA=""
if [[ $# -eq 0 ]]; then
   :
elif [[ $# -eq 2 && "$1" == "--sha" && "$2" =~ ^[0-9a-f]{40}$ ]]; then
   WANT_SHA="$2"
else
   echo "usage: $0 [--sha <full 40-character lowercase hex sha>]" >&2
   exit 2
fi

SHA="$(git -C "$ROOT" rev-parse --verify HEAD 2>/dev/null)" || SHA=""
if [[ -z "$SHA" ]]; then
   fail "cannot resolve HEAD in $ROOT"
   echo "DEPLOY GATE: FAIL" >&2
   exit 1
fi

# --- (0) HEAD is the commit the caller is going to build ----------------------------------------
if [[ -n "$WANT_SHA" && "$SHA" != "$WANT_SHA" ]]; then
   fail "HEAD is $SHA but the gate was asked about $WANT_SHA (HEAD moved or the wrong commit is checked out)"
   echo "DEPLOY GATE: FAIL for $WANT_SHA" >&2
   exit 1
fi

# --- (a) clean working tree ---------------------------------------------------------------------
if ! STATUS="$(git -C "$ROOT" status --porcelain --untracked-files=all 2>&1)"; then
   fail "git status failed, cannot tell whether the working tree is clean"
elif [[ -n "$STATUS" ]]; then
   total=0
   paths=""
   while IFS= read -r line; do
      total=$((total + 1))
      if [[ $total -le 20 ]]; then paths+="${paths:+, }${line:3}"; fi
   done <<< "$STATUS"
   more=""
   if [[ $total -gt 20 ]]; then more=" (and $((total - 20)) more)"; fi
   fail "working tree is not clean, so what was checked is not commit ${SHA:0:12}: $paths$more"
fi

# --- (b) GitHub Actions: newest run of every required check succeeded on this exact sha ---------
select_github_api
if [[ "$GITHUB_API" == none ]]; then
   fail "neither a signed-in gh nor curl is available, cannot verify CI for ${SHA:0:12}"
else
   FULL="$(github_full_sha "$REPO" "$SHA")" || FULL=""
   if [[ "$FULL" != "$SHA" ]]; then
      fail "commit $SHA not found on GitHub $REPO (push it and let CI run), or the GitHub API call failed"
   elif ! RUNS="$(newest_check_runs "$REPO" "$SHA")"; then
      fail "GitHub check-runs request failed or was not complete check-run JSON for $SHA, cannot verify CI"
   else
      wanted=()
      IFS=',' read -ra wanted <<< "$REQUIRED"
      handled=","
      if [[ ${#wanted[@]} -gt 0 ]]; then
         for want in "${wanted[@]}"; do
            [[ -n "$want" ]] || continue
            # A name listed twice (an extra that repeats a default) is checked, and reported, once.
            case "$handled" in *",$want,"*) continue ;; esac
            handled+="$want,"
            found=0
            while IFS=$'\t' read -r name status conclusion; do
               [[ "$name" == "$want" ]] || continue
               found=1
               if ! check_run_ok "$status" "$conclusion"; then
                  fail "required check '$want' did not pass on ${SHA:0:12} (newest run is $status / $conclusion)"
               fi
            done <<< "$RUNS"
            if [[ $found -eq 0 ]]; then fail "required check '$want' missing on ${SHA:0:12} (no GitHub Actions run)"; fi
         done
      fi
   fi
fi

# --- (c) local release gate record --------------------------------------------------------------
RECORD="$GATE_DIR/$SHA.json"
if [[ ! -f "$RECORD" ]]; then
   fail "release gate record missing: $RECORD (run scripts/release/run-local-gate.sh at this commit)"
else
   # The record is compared in node, value against value (no text round trip): exit 3 unreadable, 4 other sha, 5 not passed.
   node -e '
      let r;
      try { r = JSON.parse(require("fs").readFileSync(process.argv[1], "utf8")); } catch (err) { process.exit(3); }
      if (r === null || typeof r !== "object" || r.sha !== process.argv[2]) process.exit(4);
      if (r.overall_pass !== true) process.exit(5);
   ' "$RECORD" "$SHA" 2>/dev/null
   case $? in
      0) ;;
      4) fail "release gate record is for another sha ($RECORD)" ;;
      5) fail "release gate record overall_pass is not true ($RECORD)" ;;
      *) fail "release gate record unreadable: $RECORD" ;;
   esac
fi

if [[ $FAILED -eq 0 ]]; then
   echo "DEPLOY GATE: PASS for $SHA (HEAD is that commit, clean tree, CI green, local release gate passed)"
   exit 0
fi
echo "DEPLOY GATE: FAIL for $SHA ($FAILED failed condition(s))" >&2
exit 1
