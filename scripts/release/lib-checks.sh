#!/usr/bin/env bash
# Shared GitHub Actions check-run rule for check-gate.sh and require-deploy-gate.sh. Source it, do not run it.
#
# The NEWEST run of each check name on a commit (highest check run id) decides. An older run of the same
# name (for example a cancelled duplicate from another push) does not matter, and a newer non-success run
# fails the check even when an older run succeeded. Only runs from the github-actions app count; a check of
# the same name reported by any other app is ignored. Needs node, and either a signed-in gh or curl.
#
# GitHub client: a signed-in `gh` (gh installed and `gh auth status` succeeds) is used first. Otherwise the
# public REST API is read with curl (both repos are public). Every curl answer must be a COMPLETE JSON
# document: a curl failure, a final HTTP status outside 200-299 (checked explicitly, curl -f alone lets a
# 3xx without a Location through), malformed or truncated JSON, or bytes after the JSON all fail closed.
# The raw bytes of each answer are piped straight into node (never held in a shell variable, which cannot
# keep NUL bytes); only node's validated output is captured.
#
# Paging: the check-runs answer is read page by page. Every page must announce the SAME total_count, and the
# pages together must hold exactly that many DISTINCT run ids. A page that overlaps another, a changed
# total_count or a short answer fails closed. That is all this checks: a change that leaves the total and the
# later pages as they were (a run replaced on a page that was already read) is not detectable this way.

# select_github_api: sets GITHUB_API to gh, curl or none. Call it at top level (not inside $(...)) so the
# choice, and the note below, happen once.
select_github_api() {
   GITHUB_API=none
   if command -v gh >/dev/null 2>&1 && gh auth status >/dev/null 2>&1; then
      GITHUB_API=gh
   elif command -v curl >/dev/null 2>&1; then
      GITHUB_API=curl
      echo "note: gh is not installed or not signed in, reading the public GitHub API with curl" >&2
   fi
}

# Reads one curl answer on stdin (the body, then "\nHTTP_STATUS:<final status>" from curl -w), as raw bytes.
# argv[1] is the kind of answer expected:
#   commit  -> prints the 40-hex "sha"
#   page    -> prints "<total_count>\t<runs on this page>" and then the page as one line of normalized JSON
# Exits 1 on anything else: no status trailer, status outside 200-299, invalid UTF-8, a BOM, JSON that does not
# parse whole (a trailing NUL or any other extra byte included), or JSON of the wrong shape.
_GITHUB_PARSE='
   const kind = process.argv[1];
   const fail = () => process.exit(1);
   let text;
   try { text = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(require("fs").readFileSync(0)); } catch (err) { fail(); }
   const trailer = /^([\s\S]*)\nHTTP_STATUS:(\d{3})$/.exec(text);
   if (!trailer) fail();
   const status = Number(trailer[2]);
   if (status < 200 || status > 299) fail();
   let doc;
   try { doc = JSON.parse(trailer[1]); } catch (err) { fail(); }
   if (doc === null || typeof doc !== "object" || Array.isArray(doc)) fail();
   if (kind === "commit") {
      if (typeof doc.sha !== "string" || !/^[0-9a-f]{40}$/.test(doc.sha)) fail();
      console.log(doc.sha);
   } else if (kind === "page") {
      if (!Array.isArray(doc.check_runs) || !Number.isSafeInteger(doc.total_count) || doc.total_count < 0) fail();
      const runs = doc.check_runs.map(run => {
         if (run === null || typeof run !== "object" || !Number.isSafeInteger(run.id)) fail();
         const slug = run.app && typeof run.app.slug === "string" ? run.app.slug : null;
         return { id: run.id, name: typeof run.name === "string" ? run.name : null, status: run.status, conclusion: run.conclusion == null ? null : run.conclusion, app: { slug } };
      });
      console.log(doc.total_count + "\t" + runs.length);
      console.log(JSON.stringify({ total_count: doc.total_count, check_runs: runs }));
   } else fail();
'

# _github_json <commit|page> <url>: one GET against the public API; the validated output of _GITHUB_PARSE on
# stdout, non-zero on a curl failure or any validation failure. pipefail makes a failing curl fail the pipe.
_github_json() (
   set -o pipefail
   curl -fsSL --connect-timeout 10 --max-time 60 -H 'Accept: application/vnd.github+json' -w '\nHTTP_STATUS:%{http_code}' "$2" 2>/dev/null \
      | node -e "$_GITHUB_PARSE" "$1"
)

# github_full_sha <repo> <sha-or-prefix>
# Prints the full 40-hex commit sha, or nothing and returns non-zero when the commit is unknown or the call fails.
github_full_sha() {
   [[ -n "${GITHUB_API:-}" ]] || select_github_api
   case "$GITHUB_API" in
      gh) gh api "repos/$1/commits/$2" --jq .sha 2>/dev/null ;;
      curl) _github_json commit "https://api.github.com/repos/$1/commits/$2" ;;
      *) return 1 ;;
   esac
}

# _curl_check_run_pages <repo> <full_sha>
# Prints every page of the check-runs answer, validated and normalized, one JSON document per line. Pages are
# read until the runs collected reach total_count (no fixed page limit: each page must add runs, an empty page
# or more runs than total_count fails); newest_check_runs then checks the pages against each other.
_curl_check_run_pages() {
   local page=1 got=0 total=-1 out head body t n all=""
   while :; do
      if [[ $page -eq 1 ]]; then
         out="$(_github_json page "https://api.github.com/repos/$1/commits/$2/check-runs?per_page=100")" || return 1
      else
         out="$(_github_json page "https://api.github.com/repos/$1/commits/$2/check-runs?per_page=100&page=$page")" || return 1
      fi
      head="${out%%$'\n'*}"
      body="${out#*$'\n'}"
      IFS=$'\t' read -r t n <<< "$head"
      # A changed total_count means the result set moved while it was being read.
      if [[ $total -lt 0 ]]; then total=$t; elif [[ $t -ne $total ]]; then return 1; fi
      got=$((got + n))
      all+="$body"$'\n'
      if [[ $got -eq $total ]]; then break; fi
      # More runs than announced cannot be one consistent result set.
      if [[ $got -gt $total ]]; then return 1; fi
      # More runs are announced than were delivered. There is no fixed page limit: every page that adds at
      # least one run moves got toward the validated total, so the loop ends. An empty page makes no
      # progress and cannot be trusted.
      if [[ $n -eq 0 ]]; then return 1; fi
      page=$((page + 1))
   done
   printf '%s' "$all"
}

# newest_check_runs <repo> <full_sha>
# Prints one "name<TAB>status<TAB>conclusion" line per check name (first-seen order); conclusion is "none"
# while a run has none. Returns non-zero when the API call fails or its output is not complete, consistent
# check-run JSON (see "Paging" above).
newest_check_runs() {
   [[ -n "${GITHUB_API:-}" ]] || select_github_api
   case "$GITHUB_API" in
      gh) ( set -o pipefail; gh api --paginate "repos/$1/commits/$2/check-runs?per_page=100" 2>/dev/null | _newest_runs_from_pages ) ;;
      curl)
         local pages
         pages="$(_curl_check_run_pages "$1" "$2")" || return 1
         printf '%s\n' "$pages" | _newest_runs_from_pages ;;
      *) return 1 ;;
   esac
}

# Reads check-run page documents on stdin (gh api --paginate prints one JSON document per page, back to
# back, so they are split at the top level and each is parsed whole). Fails unless all pages agree on
# total_count and hold exactly that many distinct run ids.
_newest_runs_from_pages() {
   node -e '
      const fail = () => process.exit(1);
      let input;
      try { input = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(require("fs").readFileSync(0)); } catch (err) { fail(); }
      const pages = [];
      let depth = 0, start = 0, inString = false, escaped = false;
      for (let i = 0; i < input.length; i++) {
         const ch = input[i];
         if (depth === 0) {
            if (ch === "{") { depth = 1; start = i; } else if (!/\s/.test(ch)) fail();
         } else if (inString) {
            if (escaped) escaped = false;
            else if (ch === "\\") escaped = true;
            else if (ch === "\"") inString = false;
         } else if (ch === "\"") inString = true;
         else if (ch === "{") depth++;
         else if (ch === "}" && --depth === 0) {
            try { pages.push(JSON.parse(input.slice(start, i + 1))); } catch (err) { fail(); }
         }
      }
      if (depth !== 0 || pages.length === 0) fail();
      // One consistent result set: the same total_count on every page and exactly that many distinct ids.
      let total = null;
      const ids = new Set();
      for (const page of pages) {
         if (!Array.isArray(page.check_runs) || !Number.isSafeInteger(page.total_count) || page.total_count < 0) fail();
         if (total === null) total = page.total_count;
         else if (page.total_count !== total) fail();
         for (const run of page.check_runs) {
            if (run === null || typeof run !== "object" || !Number.isSafeInteger(run.id) || ids.has(run.id)) fail();
            ids.add(run.id);
         }
      }
      if (ids.size !== total) fail();
      const clean = value => String(value).replace(/[\t\r\n]/g, " ");
      const newest = new Map();
      for (const page of pages) {
         for (const run of page.check_runs) {
            if (!run.app || run.app.slug !== "github-actions") continue;
            if (typeof run.name !== "string") fail();
            // status must be a string and conclusion a string or null; String() below must never turn an array into a pass.
            if (typeof run.status !== "string") fail();
            if (run.conclusion !== null && typeof run.conclusion !== "string") fail();
            const seen = newest.get(run.name);
            if (!seen || run.id > seen.id) {
               newest.set(run.name, { id: run.id, status: run.status, conclusion: run.conclusion == null ? "none" : run.conclusion });
            }
         }
      }
      for (const [name, run] of newest) console.log([clean(name), clean(run.status), clean(run.conclusion)].join("\t"));
   '
}

# check_run_ok <status> <conclusion>: true only for a completed, successful run.
check_run_ok() { [[ "$1" == "completed" && "$2" == "success" ]]; }
