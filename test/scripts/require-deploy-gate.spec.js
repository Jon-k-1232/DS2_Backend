'use strict';
// Deploy gate: scripts/release/require-deploy-gate.sh (used by deploy.sh) and the shared newest-run-wins
// check-run rule in scripts/release/lib-checks.sh (also used by check-gate.sh).
// Every case builds a throwaway git repo in os.tmpdir() with the scripts copied in and a fake `gh` (and a fake
// `curl` for the public-API fallback) first on PATH. No network, no real GitHub, no real credentials. Needs
// bash, git, tar and node (Linux and macOS).
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const { expect } = require('chai');

const REPO_ROOT = path.resolve(__dirname, '../..');
const SCRIPT_FILES = ['require-deploy-gate.sh', 'check-gate.sh', 'lib-checks.sh'];
const GIT_IDENTITY = ['-c', 'user.name=ci-test', '-c', 'user.email=ci-test@ci-test.invalid', '-c', 'commit.gpgsign=false', '-c', 'init.defaultBranch=main'];

// Answers only what the scripts ask: `gh api repos/<repo>/commits/<sha>` (prints the sha) and
// `gh api --paginate repos/<repo>/commits/<sha>/check-runs?per_page=100` (prints the RAW API JSON, one document
// per page, for the runs in FAKE_CHECK_RUNS; FAKE_PAGE_SIZE splits them over several pages). It does no
// filtering at all: the app filter and the newest-run rule are the production code's job (lib-checks.sh).
// The commit lookup must use exactly `--jq .sha` (what the scripts do). A check-runs request must use
// --paginate and no --jq/--template, so the production query cannot move the filtering back into gh unseen.
// FAKE_GH_AUTH_FAIL=1 makes it behave like a gh that is installed but not signed in: every call fails.
const FAKE_GH = `#!/bin/bash
if [ "\${FAKE_GH_AUTH_FAIL:-}" = 1 ]; then echo "You are not logged into any GitHub hosts." >&2; exit 1; fi
if [ "\${1:-}" = auth ]; then [ "\${2:-}" = status ] && exit 0; exit 2; fi
if [ "\${FAKE_GH_FAIL:-}" = 1 ]; then echo "gh: HTTP 500" >&2; exit 1; fi
[ "\${1:-}" = api ] || exit 2
shift
endpoint=""; jq=""; paginate=0
while [ $# -gt 0 ]; do
   case "$1" in
      repos/*) endpoint="$1" ;;
      --paginate) paginate=1 ;;
      --jq) jq="\${2:-}"; shift ;;
      *) echo "fake gh: unsupported argument $1" >&2; exit 2 ;;
   esac
   shift
done
case "$endpoint" in
   */check-runs*)
      if [ "$paginate" != 1 ] || [ -n "$jq" ]; then echo "fake gh: check-runs needs --paginate and no --jq" >&2; exit 2; fi
      if [ "\${FAKE_GH_GARBAGE:-}" = 1 ]; then echo "<html>not json</html>"; exit 0; fi
      "$FAKE_NODE" -e '
         const runs = JSON.parse(process.env.FAKE_CHECK_RUNS || "[]");
         const size = Number(process.env.FAKE_PAGE_SIZE) || Math.max(runs.length, 1);
         for (let i = 0; i < Math.max(runs.length, 1); i += size) {
            console.log(JSON.stringify({ total_count: runs.length, check_runs: runs.slice(i, i + size) }, null, 2));
         }' ;;
   */commits/*)
      if [ "$jq" != ".sha" ]; then echo "fake gh: commit lookup needs --jq .sha" >&2; exit 2; fi
      if [ "\${FAKE_GH_NO_COMMIT:-}" = 1 ]; then echo "gh: Not Found (HTTP 404)" >&2; exit 1; fi
      asked="\${endpoint##*/commits/}"
      # FAKE_COMMIT_SHA_FOR limits the substituted answer to one asked-for sha; other lookups answer with what was asked.
      if [ -n "\${FAKE_COMMIT_SHA:-}" ] && { [ -z "\${FAKE_COMMIT_SHA_FOR:-}" ] || [ "$asked" = "\${FAKE_COMMIT_SHA_FOR:-}" ]; }; then
         echo "$FAKE_COMMIT_SHA"
      else
         echo "$asked"
      fi ;;
   *) exit 2 ;;
esac
`;

// Stands in for curl against https://api.github.com. It insists on the Accept header, on the public API host and
// on the exact write-out format the scripts use (`\nHTTP_STATUS:%{http_code}`, printed after the body), logs
// every URL to $FAKE_CURL_LOG, and serves RAW API JSON: `/commits/<sha>` -> {"sha": ...} and
// `/commits/<sha>/check-runs?per_page=100[&page=N]` -> a page of FAKE_CHECK_RUNS (FAKE_PAGE_SIZE per page,
// default all; FAKE_TOTAL_COUNT overrides total_count; FAKE_COMMIT_SHA is the sha a commit lookup answers with
// instead of the one asked for). FAKE_CURL_PAGES (a JSON array of whole page documents)
// replaces all of that: page N is element N-1, and a page past the end is a 404. Failure modes:
//   FAKE_CURL_FAIL           what curl -f does on a 5xx: message on stderr, exit 22
//   FAKE_CURL_MALFORMED      truncated JSON, exit 0
//   FAKE_CURL_NO_COMMIT      404 on the commit lookup
//   FAKE_CURL_STATUS_RUNS / FAKE_CURL_STATUS_COMMIT   a valid body but another final HTTP status, exit 0 (what
//                            curl -fL does for a 3xx without a Location header)
//   FAKE_CURL_NUL_RUNS / FAKE_CURL_NUL_COMMIT = 1     a valid body followed by one raw NUL byte
//   FAKE_CURL_EXIT_RUNS / FAKE_CURL_EXIT_COMMIT = <n> a complete valid body and HTTP 200, then exit status n
//                            (a transfer that breaks after the data, for example curl exit 18)
const FAKE_CURL = `#!/bin/bash
url=""; accept=0; wfmt=""
while [ $# -gt 0 ]; do
   case "$1" in
      -H) [ "\${2:-}" = "Accept: application/vnd.github+json" ] && accept=1; shift ;;
      -w) wfmt="\${2:-}"; shift ;;
      --connect-timeout|--max-time) shift ;;
      -*) ;;
      *) url="$1" ;;
   esac
   shift
done
echo "$url" >> "$FAKE_CURL_LOG"
[ "$accept" = 1 ] || { echo "fake curl: missing Accept header" >&2; exit 2; }
[ "$wfmt" = '\\nHTTP_STATUS:%{http_code}' ] || { echo "fake curl: unexpected -w format $wfmt" >&2; exit 2; }
case "$url" in https://api.github.com/repos/*) ;; *) echo "fake curl: unexpected url $url" >&2; exit 2 ;; esac
if [ "\${FAKE_CURL_FAIL:-}" = 1 ]; then echo "curl: (22) The requested URL returned error: 500" >&2; exit 22; fi
status=200; nul=0; code=0
case "$url" in
   */check-runs\\?per_page=100*)
      status="\${FAKE_CURL_STATUS_RUNS:-200}"; nul="\${FAKE_CURL_NUL_RUNS:-0}"; code="\${FAKE_CURL_EXIT_RUNS:-0}"
      if [ "\${FAKE_CURL_MALFORMED:-}" = 1 ]; then printf '{"total_count": 3, "check_runs": [{"id": 1, "na'
      else
         page=1
         case "$url" in *"&page="*) page="\${url##*&page=}" ;; esac
         PAGE="$page" "$FAKE_NODE" -e '
            const page = Number(process.env.PAGE);
            if (process.env.FAKE_CURL_PAGES) {
               const doc = JSON.parse(process.env.FAKE_CURL_PAGES)[page - 1];
               if (!doc) process.exit(22);
               console.log(JSON.stringify(doc, null, 2));
            } else {
               const runs = JSON.parse(process.env.FAKE_CHECK_RUNS || "[]");
               const size = Number(process.env.FAKE_PAGE_SIZE) || Math.max(runs.length, 1);
               const total = process.env.FAKE_TOTAL_COUNT ? Number(process.env.FAKE_TOTAL_COUNT) : runs.length;
               console.log(JSON.stringify({ total_count: total, check_runs: runs.slice((page - 1) * size, page * size) }, null, 2));
            }' || { echo "curl: (22) The requested URL returned error: 404" >&2; exit 22; }
      fi ;;
   */commits/*)
      if [ "\${FAKE_CURL_NO_COMMIT:-}" = 1 ]; then echo "curl: (22) The requested URL returned error: 404" >&2; exit 22; fi
      status="\${FAKE_CURL_STATUS_COMMIT:-200}"; nul="\${FAKE_CURL_NUL_COMMIT:-0}"; code="\${FAKE_CURL_EXIT_COMMIT:-0}"
      sha="\${FAKE_COMMIT_SHA:-\${url##*/commits/}}"
      echo "{ \\"sha\\": \\"$sha\\", \\"commit\\": { \\"message\\": \\"x } { y\\" } }" ;;
   *) exit 2 ;;
esac
[ "$nul" = 1 ] && printf '\\0'
printf '\\nHTTP_STATUS:%s' "$status"
exit "$code"
`;

// A check run as the GitHub API returns it (the title carries braces and quotes on purpose, for the JSON splitter).
const run = (id, name, status = 'completed', conclusion = 'success', app = 'github-actions') => ({
   id, name, status, conclusion, app: { slug: app }, output: { title: 'x } { " \\" y' }
});
const GREEN = [run(1, 'unit'), run(2, 'integration-synthetic'), run(3, 'drift')];
const without = name => GREEN.filter(r => r.name !== name);
const replace = (name, replacement) => GREEN.map(r => (r.name === name ? replacement : r));

const baseEnv = () => {
   const env = { ...process.env };
   for (const key of Object.keys(env)) {
      if (key.startsWith('GIT_') || key.startsWith('FAKE_')) delete env[key];
   }
   delete env.BACKEND_REQUIRED_CHECKS;
   delete env.FRONTEND_REQUIRED_CHECKS;
   delete env.RELEASE_GATE_DIR;
   env.GIT_CONFIG_NOSYSTEM = '1';
   env.GIT_CONFIG_GLOBAL = os.devNull;
   return env;
};

const git = (cwd, ...args) => {
   const result = spawnSync('git', [...GIT_IDENTITY, ...args], { cwd, env: baseEnv(), encoding: 'utf8' });
   if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
   return result.stdout.trim();
};

const findOnPath = name => {
   for (const dir of (process.env.PATH || '').split(path.delimiter)) {
      const candidate = path.join(dir, name);
      try {
         fs.accessSync(candidate, fs.constants.X_OK);
         if (fs.statSync(candidate).isFile()) return candidate;
      } catch (err) { /* not here */ }
   }
   throw new Error(`${name} not found on PATH`);
};

const tmpDirs = [];
after(() => {
   for (const dir of tmpDirs) fs.rmSync(dir, { recursive: true, force: true });
});

// Stubs for the deploy.sh cases. They log every call to $STUB_LOG.
const STUB_AWS = `#!/bin/bash
echo "aws $*" >> "$STUB_LOG"
case "$*" in
   *sts*) echo 123456789012 ;;
   *get-login-password*) echo not-a-password ;;
   *list-tasks*) echo None ;;
esac
exit 0
`;
// `docker build ... -` reads the build context (a tar) from stdin; keep it in $STUB_CONTEXT for inspection.
const STUB_DOCKER = `#!/bin/bash
echo "docker $*" >> "$STUB_LOG"
[ "\${1:-}" = login ] && cat > /dev/null
[ "\${1:-}" = build ] && cat > "$STUB_CONTEXT"
exit 0
`;

// One throwaway repo (one commit) with the scripts at scripts/release/, a fake gh and a gate-record dir.
// With { deploy: true } the repo also holds deploy.sh (its absolute aws path pointed at a stub) and stub
// aws/docker on PATH that log to c.stubLog.
const makeCase = ({ deploy = false } = {}) => {
   const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'ds2-deploy-gate-')));
   tmpDirs.push(dir);
   const repo = path.join(dir, 'repo');
   const binDir = path.join(dir, 'bin');
   const gateDir = path.join(dir, 'gate');
   fs.mkdirSync(path.join(repo, 'scripts/release'), { recursive: true });
   fs.mkdirSync(binDir);
   fs.mkdirSync(gateDir);
   for (const file of SCRIPT_FILES) {
      fs.copyFileSync(path.join(REPO_ROOT, 'scripts/release', file), path.join(repo, 'scripts/release', file));
   }
   fs.writeFileSync(path.join(repo, '.gitignore'), 'ignored.txt\nrelease-gate/\n');
   fs.writeFileSync(path.join(repo, 'tracked.txt'), 'tracked\n');
   fs.writeFileSync(path.join(binDir, 'gh'), FAKE_GH, { mode: 0o755 });
   fs.writeFileSync(path.join(binDir, 'curl'), FAKE_CURL, { mode: 0o755 });
   const stubLog = path.join(dir, 'stub.log');
   const stubContext = path.join(dir, 'context.tar');
   const curlLog = path.join(dir, 'curl.log');
   if (deploy) {
      const original = fs.readFileSync(path.join(REPO_ROOT, 'deploy.sh'), 'utf8');
      const stubbed = original.split('/usr/local/aws-cli/aws').join(path.join(binDir, 'aws'));
      expect(stubbed, 'deploy.sh calls aws by its absolute path').not.to.equal(original);
      fs.writeFileSync(path.join(repo, 'deploy.sh'), stubbed, { mode: 0o755 });
      fs.writeFileSync(path.join(binDir, 'aws'), STUB_AWS, { mode: 0o755 });
      fs.writeFileSync(path.join(binDir, 'docker'), STUB_DOCKER, { mode: 0o755 });
   }
   git(repo, 'init', '-q');
   git(repo, 'add', '-A');
   git(repo, 'commit', '-q', '-m', 'init');
   const sha = git(repo, 'rev-parse', 'HEAD');
   const env = {
      ...baseEnv(),
      PATH: `${binDir}${path.delimiter}${process.env.PATH}`,
      RELEASE_GATE_DIR: gateDir,
      FAKE_NODE: process.execPath,
      FAKE_CHECK_RUNS: JSON.stringify(GREEN),
      STUB_LOG: stubLog,
      STUB_CONTEXT: stubContext,
      FAKE_CURL_LOG: curlLog
   };
   return { dir, repo, binDir, gateDir, sha, env, stubLog, stubContext, curlLog };
};

// A PATH holding only what the scripts need (never a real gh or curl from this machine), optionally with the
// fake curl, for the "gh is not installed" cases.
const noGhPath = (c, { curl }) => {
   const tools = path.join(c.dir, 'tools');
   fs.mkdirSync(tools, { recursive: true });
   for (const name of ['git', 'node', 'awk', 'dirname', 'grep']) {
      const link = path.join(tools, name);
      if (!fs.existsSync(link)) fs.symlinkSync(name === 'node' ? process.execPath : findOnPath(name), link);
   }
   if (curl) fs.copyFileSync(path.join(c.binDir, 'curl'), path.join(tools, 'curl'));
   if (curl) fs.chmodSync(path.join(tools, 'curl'), 0o755);
   return tools;
};
const readCurlLog = c => (fs.existsSync(c.curlLog) ? fs.readFileSync(c.curlLog, 'utf8') : '');

const writeRecord = (c, { sha = c.sha, overall_pass = true, file = c.sha } = {}) => {
   const record = { gate_version: 1, sha, overall_pass, integration: { totals: { specs: 2, specs_passed: overall_pass ? 2 : 1 } } };
   fs.writeFileSync(path.join(c.gateDir, `${file}.json`), JSON.stringify(record));
};

const bash = (c, script, args = []) => {
   const result = spawnSync('/bin/bash', [path.join(c.repo, 'scripts/release', script), ...args], { cwd: c.dir, env: c.env, encoding: 'utf8' });
   return { status: result.status, out: `${result.stdout}${result.stderr}` };
};
const gate = (c, args = []) => bash(c, 'require-deploy-gate.sh', args);

// Runs a script of the case's repo by a RELATIVE path (repo/<file>) from the case directory, with CDPATH
// pointing at a directory that holds a competing checkout under the same name (see makeDecoy).
const bashRelative = (c, file, args = []) => {
   const result = spawnSync('/bin/bash', [path.join('repo', file), ...args], { cwd: c.dir, env: { ...c.env, CDPATH: c.decoyRoot }, encoding: 'utf8' });
   return { status: result.status, out: `${result.stdout}${result.stderr}` };
};

// A second git checkout at <dir>/decoys/repo with its own scripts, deploy.sh, a file of its own and a different
// HEAD. A script that lets CDPATH pick its directory runs this one instead of the real checkout.
const makeDecoy = c => {
   c.decoyRoot = path.join(c.dir, 'decoys');
   const decoy = path.join(c.decoyRoot, 'repo');
   fs.mkdirSync(path.join(decoy, 'scripts/release'), { recursive: true });
   for (const file of SCRIPT_FILES) fs.copyFileSync(path.join(REPO_ROOT, 'scripts/release', file), path.join(decoy, 'scripts/release', file));
   if (fs.existsSync(path.join(c.repo, 'deploy.sh'))) fs.copyFileSync(path.join(c.repo, 'deploy.sh'), path.join(decoy, 'deploy.sh'));
   fs.writeFileSync(path.join(decoy, 'decoy-file.txt'), 'decoy\n');
   git(decoy, 'init', '-q');
   git(decoy, 'add', '-A');
   git(decoy, 'commit', '-q', '-m', 'decoy');
   return decoy;
};

// Leaves the checkout looking clean to a git that follows replace refs while HEAD stays on c.sha: the working
// tree and the index hold another commit's tree (it adds evil.txt) and `git replace` makes that commit stand in
// for c.sha. Only a git that ignores replace refs sees the difference.
const plantReplaceRef = c => {
   git(c.repo, 'checkout', '-q', '-b', 'other');
   fs.writeFileSync(path.join(c.repo, 'evil.txt'), 'evil\n');
   git(c.repo, 'add', '-A');
   git(c.repo, 'commit', '-q', '-m', 'other');
   const other = git(c.repo, 'rev-parse', 'HEAD');
   git(c.repo, 'checkout', '-q', 'main');
   git(c.repo, 'checkout', '-q', other, '--', '.');
   git(c.repo, 'replace', c.sha, other);
   return other;
};

describe('deploy gate (scripts/release/require-deploy-gate.sh)', function () {
   this.timeout(60000);

   const greenCase = () => {
      const c = makeCase();
      writeRecord(c);
      return c;
   };

   it('passes when the tree is clean, CI is green on this sha and the release record passed', () => {
      const c = greenCase();
      const result = gate(c);
      expect(result.out).to.include(`DEPLOY GATE: PASS for ${c.sha}`);
      expect(result.status).to.equal(0);
   });

   describe('working tree', () => {
      it('fails with a dirty tracked file and names it', () => {
         const c = greenCase();
         fs.appendFileSync(path.join(c.repo, 'tracked.txt'), 'changed\n');
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/working tree is not clean.*tracked\.txt/);
      });

      it('fails with an untracked file and names it', () => {
         const c = greenCase();
         fs.writeFileSync(path.join(c.repo, 'new-file.txt'), 'x\n');
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/working tree is not clean.*new-file\.txt/);
      });

      it('lists at most 20 paths', () => {
         const c = greenCase();
         for (let i = 0; i < 25; i++) fs.writeFileSync(path.join(c.repo, `extra-${String(i).padStart(2, '0')}.txt`), 'x\n');
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.include('extra-19.txt');
         expect(result.out).not.to.include('extra-20.txt');
         expect(result.out).to.include('(and 5 more)');
      });

      it('ignores a gitignored file', () => {
         const c = greenCase();
         fs.writeFileSync(path.join(c.repo, 'ignored.txt'), 'x\n');
         const result = gate(c);
         expect(result.out).to.include('DEPLOY GATE: PASS');
         expect(result.status).to.equal(0);
      });
   });

   describe('GitHub Actions checks', () => {
      it('fails when a required check has no run', () => {
         const c = greenCase();
         c.env.FAKE_CHECK_RUNS = JSON.stringify(without('drift'));
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/required check 'drift' missing/);
      });

      it('fails when a required check failed', () => {
         const c = greenCase();
         c.env.FAKE_CHECK_RUNS = JSON.stringify(replace('integration-synthetic', run(2, 'integration-synthetic', 'completed', 'failure')));
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/required check 'integration-synthetic' did not pass.*completed \/ failure/);
      });

      it('fails while a required check is still in progress', () => {
         const c = greenCase();
         c.env.FAKE_CHECK_RUNS = JSON.stringify(replace('unit', run(1, 'unit', 'in_progress', null)));
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/required check 'unit' did not pass.*in_progress \/ none/);
      });

      it('lets a newer success win over an older cancelled run of the same name', () => {
         const c = greenCase();
         c.env.FAKE_CHECK_RUNS = JSON.stringify([run(10, 'unit', 'completed', 'cancelled'), ...GREEN.map(r => ({ ...r, id: r.id + 100 }))]);
         const result = gate(c);
         expect(result.out).to.include('DEPLOY GATE: PASS');
         expect(result.status).to.equal(0);
      });

      it('lets a newer cancelled run fail the gate even when an older run succeeded', () => {
         const c = greenCase();
         // Newest wins by id, not by position in the list.
         c.env.FAKE_CHECK_RUNS = JSON.stringify([run(500, 'unit', 'completed', 'cancelled'), ...GREEN]);
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/required check 'unit' did not pass.*completed \/ cancelled/);
      });

      it('ignores a required check name reported by another app', () => {
         const c = greenCase();
         c.env.FAKE_CHECK_RUNS = JSON.stringify(replace('drift', run(3, 'drift', 'completed', 'success', 'some-other-app')));
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/required check 'drift' missing/);
      });

      it('does not let a newer success from another app hide a failed github-actions run', () => {
         const c = greenCase();
         c.env.FAKE_CHECK_RUNS = JSON.stringify([
            ...replace('unit', run(1, 'unit', 'completed', 'failure')),
            run(900, 'unit', 'completed', 'success', 'some-other-app')
         ]);
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/required check 'unit' did not pass.*completed \/ failure/);
      });

      it('reads every page of the check-runs answer', () => {
         const c = greenCase();
         c.env.FAKE_PAGE_SIZE = '1';
         c.env.FAKE_CHECK_RUNS = JSON.stringify([run(9, 'unit', 'completed', 'cancelled'), ...GREEN.map(r => ({ ...r, id: r.id + 100 })), run(500, 'drift', 'completed', 'cancelled')]);
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/required check 'drift' did not pass.*completed \/ cancelled/);
         expect(result.out).not.to.match(/required check 'unit'/);
      });

      it('fails closed when gh answers with something that is not check-run JSON', () => {
         const c = greenCase();
         c.env.FAKE_GH_GARBAGE = '1';
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/check-runs request failed/);
      });

      it('adds the names in BACKEND_REQUIRED_CHECKS to the required ones', () => {
         const c = greenCase();
         c.env.BACKEND_REQUIRED_CHECKS = 'unit,lint';
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/required check 'lint' missing/);
         // 'unit' is both a default and listed again: reported at most once.
         expect(result.out.split('\n').filter(line => line.startsWith('FAIL: '))).to.have.lengthOf(1);
      });

      it('lets BACKEND_REQUIRED_CHECKS add checks but never drop a default one', () => {
         for (const override of ['unit', '', ',,', 'lint']) {
            const c = greenCase();
            c.env.BACKEND_REQUIRED_CHECKS = override;
            c.env.FAKE_CHECK_RUNS = JSON.stringify([...replace('drift', run(3, 'drift', 'completed', 'failure')), run(4, 'lint')]);
            const result = gate(c);
            expect(result.status, `BACKEND_REQUIRED_CHECKS='${override}'`).to.equal(1);
            expect(result.out).to.match(/required check 'drift' did not pass.*completed \/ failure/);
         }
      });

      it('passes when the extra required check is green too', () => {
         const c = greenCase();
         c.env.BACKEND_REQUIRED_CHECKS = 'lint';
         c.env.FAKE_CHECK_RUNS = JSON.stringify([...GREEN, run(4, 'lint')]);
         const result = gate(c);
         expect(result.out).to.include('DEPLOY GATE: PASS');
         expect(result.status).to.equal(0);
      });

      it('fails closed when two runs share an id, so the answer cannot be one consistent result set', () => {
         const c = greenCase();
         c.env.FAKE_CHECK_RUNS = JSON.stringify([...GREEN, run(1, 'unit', 'completed', 'failure')]);
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/check-runs request failed/);
      });

      it('fails closed when status or conclusion has the wrong type (single-element arrays must not read as completed / success)', () => {
         const malformed = [
            { status: ['completed'], conclusion: ['success'] },
            { status: ['completed'], conclusion: 'success' },
            { status: 'completed', conclusion: ['success'] },
            { status: 'completed', conclusion: 7 },
            { status: 5, conclusion: 'success' }
         ];
         for (const fields of malformed) {
            const c = greenCase();
            c.env.FAKE_CHECK_RUNS = JSON.stringify(replace('drift', { ...run(3, 'drift'), ...fields }));
            const result = gate(c);
            expect(result.status, JSON.stringify(fields)).to.equal(1);
            expect(result.out, JSON.stringify(fields)).to.match(/check-runs request failed/);
            expect(result.out, JSON.stringify(fields)).not.to.include('DEPLOY GATE: PASS');
         }
      });

      it('fails when the commit is not on GitHub', () => {
         const c = greenCase();
         c.env.FAKE_GH_NO_COMMIT = '1';
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/not found on GitHub/);
      });

      it('fails closed when neither gh nor curl is available', () => {
         const c = greenCase();
         c.env.PATH = noGhPath(c, { curl: false });
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/neither a signed-in gh nor curl is available/);
      });

      it('fails closed when gh is not signed in and curl is not installed', () => {
         const c = greenCase();
         c.env.FAKE_GH_AUTH_FAIL = '1';
         c.env.PATH = `${c.binDir}${path.delimiter}${noGhPath(c, { curl: false })}`;
         fs.rmSync(path.join(c.binDir, 'curl'));
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/neither a signed-in gh nor curl is available/);
      });

      it('fails closed when gh api returns non-zero', () => {
         const c = greenCase();
         c.env.FAKE_GH_FAIL = '1';
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/GitHub API call failed/);
         expect(readCurlLog(c)).to.equal('');
      });
   });

   // gh missing (or not signed in): the public REST API is read with curl, and every doubtful answer fails.
   describe('public GitHub API through curl', () => {
      const curlCase = () => {
         const c = greenCase();
         c.env.PATH = noGhPath(c, { curl: true });
         return c;
      };
      const CHECK_RUNS_URL = sha => `https://api.github.com/repos/Jon-k-1232/DS2_Backend/commits/${sha}/check-runs?per_page=100`;

      it('passes with gh absent when every required check is green', () => {
         const c = curlCase();
         const result = gate(c);
         expect(result.out).to.include(`DEPLOY GATE: PASS for ${c.sha}`);
         expect(result.status).to.equal(0);
         const log = readCurlLog(c).split('\n');
         expect(log).to.include(CHECK_RUNS_URL(c.sha));
         expect(log).to.include(`https://api.github.com/repos/Jon-k-1232/DS2_Backend/commits/${c.sha}`);
      });

      it('passes through curl when gh is installed but not signed in', () => {
         const c = greenCase();
         c.env.FAKE_GH_AUTH_FAIL = '1';
         const result = gate(c);
         expect(result.out).to.include(`DEPLOY GATE: PASS for ${c.sha}`);
         expect(result.status).to.equal(0);
         expect(readCurlLog(c).split('\n')).to.include(CHECK_RUNS_URL(c.sha));
      });

      it('fails when a required check is red', () => {
         const c = curlCase();
         c.env.FAKE_CHECK_RUNS = JSON.stringify(replace('integration-synthetic', run(2, 'integration-synthetic', 'completed', 'failure')));
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/required check 'integration-synthetic' did not pass.*completed \/ failure/);
      });

      it('fails when a required check has no run', () => {
         const c = curlCase();
         c.env.FAKE_CHECK_RUNS = JSON.stringify(without('drift'));
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/required check 'drift' missing/);
      });

      it('keeps the newest-run-per-name rule', () => {
         const c = curlCase();
         c.env.FAKE_CHECK_RUNS = JSON.stringify([run(500, 'unit', 'completed', 'cancelled'), ...GREEN]);
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/required check 'unit' did not pass.*completed \/ cancelled/);
      });

      it('fails when curl fails (non-2xx)', () => {
         const c = curlCase();
         c.env.FAKE_CURL_FAIL = '1';
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/GitHub API call failed/);
      });

      it('fails when the commit lookup fails', () => {
         const c = curlCase();
         c.env.FAKE_CURL_NO_COMMIT = '1';
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/not found on GitHub/);
      });

      it('fails when the commit lookup prints a valid sha and HTTP 200 but curl then exits non-zero', () => {
         const c = curlCase();
         c.env.FAKE_CURL_EXIT_COMMIT = '18';
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/not found on GitHub/);
         expect(result.out).not.to.include('DEPLOY GATE: PASS');
      });

      it('fails when a check-runs page is complete and HTTP 200 but curl then exits non-zero', () => {
         const c = curlCase();
         c.env.FAKE_CURL_EXIT_RUNS = '18';
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/check-runs request failed/);
         expect(result.out).not.to.include('DEPLOY GATE: PASS');
      });

      it('fails when the check-runs body is malformed or truncated JSON', () => {
         const c = curlCase();
         c.env.FAKE_CURL_MALFORMED = '1';
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/check-runs request failed/);
      });

      it('has no fixed page limit: 35 valid pages of one run each pass', () => {
         const c = curlCase();
         const extras = [];
         for (let i = 0; i < 32; i++) extras.push(run(1000 + i, `extra-${i}`));
         c.env.FAKE_PAGE_SIZE = '1';
         c.env.FAKE_CHECK_RUNS = JSON.stringify([...GREEN, ...extras]);
         const result = gate(c);
         expect(result.out).to.include(`DEPLOY GATE: PASS for ${c.sha}`);
         expect(result.status).to.equal(0);
         expect(readCurlLog(c).split('\n')).to.include(`${CHECK_RUNS_URL(c.sha)}&page=35`);
      });

      it('reads every page when the answer is split over several', () => {
         const c = curlCase();
         c.env.FAKE_PAGE_SIZE = '1';
         c.env.FAKE_CHECK_RUNS = JSON.stringify([...GREEN, run(500, 'drift', 'completed', 'cancelled')]);
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/required check 'drift' did not pass.*completed \/ cancelled/);
         expect(readCurlLog(c)).to.include('&page=4');
      });

      it('fails when fewer check runs arrive than total_count announces', () => {
         const c = curlCase();
         c.env.FAKE_TOTAL_COUNT = '10';
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/check-runs request failed/);
      });

      describe('a result set that is not one consistent answer', () => {
         const [unit, integration, drift] = GREEN;
         const page = (total, ...runs) => ({ total_count: total, check_runs: runs });

         it('passes when explicit pages agree on total_count and hold that many distinct ids', () => {
            const c = curlCase();
            c.env.FAKE_CURL_PAGES = JSON.stringify([page(3, unit, integration), page(3, drift)]);
            const result = gate(c);
            expect(result.out).to.include(`DEPLOY GATE: PASS for ${c.sha}`);
            expect(result.status).to.equal(0);
         });

         it('fails when total_count changes between pages (a rerun started while paging)', () => {
            const c = curlCase();
            c.env.FAKE_CURL_PAGES = JSON.stringify([page(3, unit, integration), page(4, drift, run(7, 'unit', 'completed', 'cancelled'))]);
            const result = gate(c);
            expect(result.status).to.equal(1);
            expect(result.out).to.match(/check-runs request failed/);
            expect(result.out).not.to.include('DEPLOY GATE: PASS');
         });

         it('fails when a later page overlaps an earlier one, even though the run count adds up', () => {
            const c = curlCase();
            // 2 + 1 runs reach total_count 3, but id 2 is on both pages and the newest drift run was never read.
            c.env.FAKE_CURL_PAGES = JSON.stringify([page(3, unit, integration), page(3, integration)]);
            const result = gate(c);
            expect(result.status).to.equal(1);
            expect(result.out).to.match(/check-runs request failed/);
         });

         it('fails when a page repeats one of its own runs', () => {
            const c = curlCase();
            c.env.FAKE_CURL_PAGES = JSON.stringify([page(3, unit, integration, integration)]);
            const result = gate(c);
            expect(result.status).to.equal(1);
            expect(result.out).to.match(/check-runs request failed/);
         });

         it('fails when more distinct runs arrive than total_count announces', () => {
            const c = curlCase();
            c.env.FAKE_CURL_PAGES = JSON.stringify([page(2, unit, integration, drift)]);
            const result = gate(c);
            expect(result.status).to.equal(1);
            expect(result.out).to.match(/check-runs request failed/);
         });

         it('fails when the pages stop before total_count is reached', () => {
            const c = curlCase();
            c.env.FAKE_CURL_PAGES = JSON.stringify([page(3, unit, integration)]);
            const result = gate(c);
            expect(result.status).to.equal(1);
            expect(result.out).to.match(/check-runs request failed/);
         });

         it('fails on an empty page while runs are still missing (no progress toward total_count)', () => {
            const c = curlCase();
            c.env.FAKE_CURL_PAGES = JSON.stringify([page(3, unit, integration), page(3), page(3, drift)]);
            const result = gate(c);
            expect(result.status).to.equal(1);
            expect(result.out).to.match(/check-runs request failed/);
            expect(readCurlLog(c)).not.to.include('&page=3');
         });
      });

      describe('answers curl -f lets through or a shell variable would mangle', () => {
         it('fails on a terminal 3xx with a valid check-runs body', () => {
            const c = curlCase();
            c.env.FAKE_CURL_STATUS_RUNS = '301';
            const result = gate(c);
            expect(result.status).to.equal(1);
            expect(result.out).to.match(/check-runs request failed/);
            expect(result.out).not.to.include('DEPLOY GATE: PASS');
         });

         it('fails on a terminal 3xx with a valid commit body', () => {
            const c = curlCase();
            c.env.FAKE_CURL_STATUS_COMMIT = '302';
            const result = gate(c);
            expect(result.status).to.equal(1);
            expect(result.out).to.match(/not found on GitHub/);
         });

         it('accepts another 2xx status with a valid body', () => {
            const c = curlCase();
            c.env.FAKE_CURL_STATUS_RUNS = '203';
            const result = gate(c);
            expect(result.out).to.include('DEPLOY GATE: PASS');
            expect(result.status).to.equal(0);
         });

         it('fails on a valid check-runs body followed by a raw NUL byte', () => {
            const c = curlCase();
            c.env.FAKE_CURL_NUL_RUNS = '1';
            const result = gate(c);
            expect(result.status).to.equal(1);
            expect(result.out).to.match(/check-runs request failed/);
            expect(result.out).not.to.include('DEPLOY GATE: PASS');
         });

         it('fails on a valid commit body followed by a raw NUL byte', () => {
            const c = curlCase();
            c.env.FAKE_CURL_NUL_COMMIT = '1';
            const result = gate(c);
            expect(result.status).to.equal(1);
            expect(result.out).to.match(/not found on GitHub/);
         });
      });

      it('fails when both gh and curl are absent', () => {
         const c = greenCase();
         c.env.PATH = noGhPath(c, { curl: false });
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/neither a signed-in gh nor curl is available/);
      });
   });

   describe('--sha', () => {
      it('passes when HEAD is the given sha', () => {
         const c = greenCase();
         const result = gate(c, ['--sha', c.sha]);
         expect(result.out).to.include(`DEPLOY GATE: PASS for ${c.sha}`);
         expect(result.status).to.equal(0);
      });

      it('fails when HEAD is a different sha', () => {
         const c = greenCase();
         const other = 'b'.repeat(40);
         const result = gate(c, ['--sha', other]);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(new RegExp(`HEAD is ${c.sha} but the gate was asked about ${other}`));
         expect(result.out).not.to.include('DEPLOY GATE: PASS');
      });

      it('fails when HEAD moved on after the sha was resolved', () => {
         const c = greenCase();
         fs.writeFileSync(path.join(c.repo, 'second.txt'), 'second\n');
         git(c.repo, 'add', '-A');
         git(c.repo, 'commit', '-q', '-m', 'second');
         writeRecord(c, { file: git(c.repo, 'rev-parse', 'HEAD'), sha: git(c.repo, 'rev-parse', 'HEAD') });
         const result = gate(c, ['--sha', c.sha]);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/HEAD is [0-9a-f]{40} but the gate was asked about/);
      });

      it('still checks the tree, CI and record for the given sha', () => {
         const c = makeCase();
         fs.writeFileSync(path.join(c.repo, 'new-file.txt'), 'x\n');
         c.env.FAKE_CHECK_RUNS = JSON.stringify(without('drift'));
         const result = gate(c, ['--sha', c.sha]);
         expect(result.status).to.equal(1);
         expect(result.out.split('\n').filter(line => line.startsWith('FAIL: '))).to.have.lengthOf(3);
      });

      it('rejects a missing, short, uppercase or extra argument with exit 2', () => {
         const c = greenCase();
         for (const args of [['--sha'], ['--sha', c.sha.slice(0, 12)], ['--sha', c.sha.toUpperCase()], ['--sha', c.sha, 'extra'], ['--bogus'], [c.sha]]) {
            const result = gate(c, args);
            expect(result.status, args.join(' ')).to.equal(2);
            expect(result.out).to.match(/usage:/);
         }
      });
   });

   describe('caller environment', () => {
      it('uses its own checkout when started by a relative path with a competing CDPATH entry', () => {
         const c = greenCase();
         makeDecoy(c);
         const result = bashRelative(c, 'scripts/release/require-deploy-gate.sh', ['--sha', c.sha]);
         expect(result.out).to.include(`DEPLOY GATE: PASS for ${c.sha}`);
         expect(result.status).to.equal(0);
      });

      it('sees replace refs as absent: a checkout that only looks clean through one fails', () => {
         const c = greenCase();
         plantReplaceRef(c);
         const result = gate(c, ['--sha', c.sha]);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/working tree is not clean.*evil\.txt/);
         expect(result.out).not.to.include('DEPLOY GATE: PASS');
      });
   });

   describe('local release gate record', () => {
      it('fails when the record is missing', () => {
         const c = makeCase();
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/release gate record missing/);
      });

      it('fails when the record says overall_pass is false', () => {
         const c = makeCase();
         writeRecord(c, { overall_pass: false });
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/overall_pass is not true/);
      });

      it('fails when the record is for another sha', () => {
         const c = makeCase();
         writeRecord(c, { sha: 'b'.repeat(40) });
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/record is for another sha/);
      });

      // Regression: the record used to be flattened to tab-separated text before it was compared.
      it('fails when the record sha is a one-element array holding the sha', () => {
         const c = makeCase();
         writeRecord(c, { sha: [c.sha], overall_pass: false });
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/record is for another sha/);
      });

      it('fails when the record sha carries a tab and a newline after the real sha', () => {
         const c = makeCase();
         writeRecord(c, { sha: `${c.sha}\ttrue\nextra`, overall_pass: false });
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/record is for another sha/);
      });

      it('fails when the record sha is padded or has another case', () => {
         const c = makeCase();
         writeRecord(c, { sha: c.sha.toUpperCase() === c.sha ? `${c.sha} ` : c.sha.toUpperCase() });
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/record is for another sha/);
      });

      it('fails when overall_pass is the string "true" or 1 rather than boolean true', () => {
         for (const overall_pass of ['true', 1]) {
            const c = makeCase();
            writeRecord(c, { overall_pass });
            const result = gate(c);
            expect(result.status, String(overall_pass)).to.equal(1);
            expect(result.out).to.match(/overall_pass is not true/);
         }
      });

      it('fails when the record is a JSON value that is not an object', () => {
         for (const body of ['null', '[]', '"x"']) {
            const c = makeCase();
            fs.writeFileSync(path.join(c.gateDir, `${c.sha}.json`), body);
            const result = gate(c);
            expect(result.status, body).to.equal(1);
            expect(result.out).to.match(/record is for another sha/);
         }
      });

      it('fails when the record is not valid JSON', () => {
         const c = makeCase();
         fs.writeFileSync(path.join(c.gateDir, `${c.sha}.json`), '{ not json');
         const result = gate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/record unreadable/);
      });
   });

   it('prints one line per failed condition', () => {
      const c = makeCase();
      fs.writeFileSync(path.join(c.repo, 'new-file.txt'), 'x\n');
      c.env.FAKE_CHECK_RUNS = JSON.stringify(without('drift'));
      const result = gate(c);
      expect(result.status).to.equal(1);
      const failures = result.out.split('\n').filter(line => line.startsWith('FAIL: '));
      expect(failures).to.have.lengthOf(3);
      expect(result.out).to.include(`DEPLOY GATE: FAIL for ${c.sha}`);
   });
});

describe('deploy entry points', () => {
   const code = file => fs.readFileSync(path.join(REPO_ROOT, file), 'utf8').split('\n')
      .map((text, index) => ({ text, index }))
      .filter(({ text }) => !/^\s*#/.test(text));
   const isCloudCommand = ({ text }) => /(^|[\s/(`|])(aws|docker)\s/.test(text);

   it('deploy.sh runs require-deploy-gate.sh before its first aws or docker command', () => {
      const lines = code('deploy.sh');
      const gateLine = lines.find(({ text }) => text.includes('scripts/release/require-deploy-gate.sh'));
      const firstCloud = lines.find(isCloudCommand);
      expect(gateLine, 'gate call').to.exist;
      expect(gateLine.text).to.match(/\|\| \{.*exit 1; \}/);
      expect(firstCloud, 'first aws/docker command').to.exist;
      expect(gateLine.index).to.be.lessThan(firstCloud.index);
      const banner = lines.find(({ text }) => text.includes('=== DS2 Backend Deploy ==='));
      expect(banner.index).to.be.lessThan(gateLine.index);
   });

   it('deploy.sh enters its own checkout and resolves the sha once, before the gate', () => {
      const lines = code('deploy.sh');
      const banner = lines.find(({ text }) => text.includes('=== DS2 Backend Deploy ==='));
      const cdLine = lines.find(({ text }) => text.trim() === 'cd "$(dirname "$0")"');
      const shaLines = lines.filter(({ text }) => /^SHA=/.test(text));
      const gateLine = lines.find(({ text }) => text.includes('scripts/release/require-deploy-gate.sh'));
      expect(cdLine, 'cd to the script directory').to.exist;
      expect(banner.index).to.be.lessThan(cdLine.index);
      expect(shaLines).to.have.lengthOf(1);
      expect(shaLines[0].text.trim()).to.equal('SHA=$(git rev-parse HEAD)');
      expect(cdLine.index).to.be.lessThan(shaLines[0].index);
      expect(shaLines[0].index).to.be.lessThan(gateLine.index);
      expect(gateLine.text).to.include('bash scripts/release/require-deploy-gate.sh --sha "$SHA"');
      // HEAD is read exactly once: nothing after the gate may re-resolve it (the tag used to).
      const revParses = lines.filter(({ text }) => /git\s+rev-parse/.test(text));
      expect(revParses).to.have.lengthOf(1);
   });

   it('clears CDPATH before the first cd and ignores replace refs before the sha is resolved', () => {
      for (const file of ['deploy.sh', 'scripts/release/require-deploy-gate.sh', 'scripts/release/check-gate.sh']) {
         const lines = code(file);
         const unsetLine = lines.find(({ text }) => /^\s*unset\b.*\bCDPATH\b/.test(text));
         const firstCd = lines.find(({ text }) => /\bcd\s/.test(text));
         expect(unsetLine, `${file}: unset CDPATH`).to.exist;
         expect(firstCd, `${file}: first cd`).to.exist;
         expect(unsetLine.index, `${file}: unset CDPATH before the first cd`).to.be.lessThan(firstCd.index);
      }
      for (const file of ['deploy.sh', 'scripts/release/require-deploy-gate.sh']) {
         const lines = code(file);
         const exportLine = lines.find(({ text }) => text.trim() === 'export GIT_NO_REPLACE_OBJECTS=1');
         const firstGit = lines.find(({ text }) => /\bgit\s+(-C\s+\S+\s+)?(rev-parse|status|archive)\b/.test(text));
         expect(exportLine, `${file}: export GIT_NO_REPLACE_OBJECTS=1`).to.exist;
         expect(firstGit, `${file}: first git command`).to.exist;
         expect(exportLine.index, `${file}: replace refs off before the first git command`).to.be.lessThan(firstGit.index);
         expect(lines.some(({ text }) => /\bunset\b.*\bGIT_NO_REPLACE_OBJECTS\b|GIT_NO_REPLACE_OBJECTS=0/.test(text)), `${file}: never turned back on`).to.equal(false);
      }
   });

   it('the spec never chains .and after .not (chai keeps the negation, which would silently negate the second check)', () => {
      const source = fs.readFileSync(__filename, 'utf8');
      // Built from pieces so this line does not match itself.
      const chained = new RegExp('\\.not\\.' + '[^;\\n]*\\.and\\.');
      expect(source.split('\n').filter(line => chained.test(line))).to.deep.equal([]);
   });

   it('check-gate.sh looks the backend commit up once', () => {
      const checkGateLines = code('scripts/release/check-gate.sh');
      const lookups = checkGateLines.filter(({ text }) => /(^|\W)full_sha\s+"\$/.test(text));
      // One lookup per check_actions call; none is left to resolve the backend sha a second time.
      expect(lookups).to.have.lengthOf(1);
      expect(lookups[0].text).to.include('|| full=""');
   });

   it('deploy.sh builds from git archive of the gated sha, never from the working tree', () => {
      const lines = code('deploy.sh');
      const builds = lines.filter(({ text }) => /\bdocker\s+build\b/.test(text));
      expect(builds, 'docker build commands').to.have.lengthOf(1);
      expect(builds[0].text).to.include('git archive --format=tar "$SHA" | docker build ');
      expect(builds[0].text).to.include('--platform linux/amd64 --no-cache -t "${ECR_REPO}:${VERSION_TAG}" -');
      // The context is stdin ("-"); no build line may end in a path such as "." (the working tree).
      expect(builds[0].text.trim()).to.match(/ -$/);
      for (const { text } of lines) {
         if (/\bdocker\s+build\b/.test(text)) expect(text.trim()).not.to.match(/\s\.$/);
      }
      expect(lines.some(({ text }) => /git\s+archive/.test(text) && !text.includes('"$SHA"'))).to.equal(false);
      const gateLine = lines.find(({ text }) => text.includes('scripts/release/require-deploy-gate.sh'));
      expect(gateLine.index).to.be.lessThan(builds[0].index);
   });

   it('deploy.sh tags the image with the timestamp and the short form of the gated sha', () => {
      const lines = code('deploy.sh');
      const tagLine = lines.find(({ text }) => /^VERSION_TAG=/.test(text));
      expect(tagLine, 'VERSION_TAG').to.exist;
      expect(tagLine.text.trim()).to.equal('VERSION_TAG="${TIMESTAMP}-${SHA:0:7}"');
      expect(lines.some(({ text }) => /^TIMESTAMP=.*date -u/.test(text))).to.equal(true);
      expect(lines.some(({ text }) => /GIT_SHA|--short/.test(text))).to.equal(false);
   });

   it('deploy-backend.sh is deprecated and exits 1 before any aws or docker command', () => {
      const lines = code('deploy-backend.sh');
      const exitLine = lines.find(({ text }) => /^\s*exit 1\s*$/.test(text));
      const firstCloud = lines.find(isCloudCommand);
      expect(exitLine, 'exit 1').to.exist;
      expect(firstCloud, 'first aws/docker command').to.exist;
      expect(exitLine.index).to.be.lessThan(firstCloud.index);
      expect(lines.map(l => l.text).join('\n')).to.match(/deprecated[\s\S]*bash deploy\.sh/);
   });

   it('deploy-backend.sh really exits 1 without running anything', () => {
      const result = spawnSync('/bin/bash', [path.join(REPO_ROOT, 'deploy-backend.sh')], { cwd: os.tmpdir(), env: { ...baseEnv(), PATH: '/nonexistent' }, encoding: 'utf8' });
      expect(result.status).to.equal(1);
      expect(result.stdout + result.stderr).to.match(/deprecated.*\n.*bash deploy\.sh/);
   });
});

describe('deploy.sh with stubbed aws and docker', function () {
   this.timeout(60000);
   const deploy = (c, cwd = c.repo) => spawnSync('/bin/bash', [path.join(c.repo, 'deploy.sh')], { cwd, env: c.env, encoding: 'utf8' });
   const readLog = c => (fs.existsSync(c.stubLog) ? fs.readFileSync(c.stubLog, 'utf8') : '');
   const contextFiles = c => spawnSync('tar', ['-tf', c.stubContext], { encoding: 'utf8' }).stdout.split('\n').filter(Boolean);

   it('refuses before any aws or docker call when the gate fails', () => {
      const c = makeCase({ deploy: true });
      writeRecord(c);
      fs.appendFileSync(path.join(c.repo, 'tracked.txt'), 'changed\n');
      const result = deploy(c);
      expect(result.status).to.equal(1);
      expect(result.stdout + result.stderr).to.include('Refusing to deploy: CI and the release gate must pass');
      expect(readLog(c)).to.equal('');
   });

   it('goes on to aws and docker when the gate passes', () => {
      const c = makeCase({ deploy: true });
      writeRecord(c);
      const result = deploy(c);
      expect(result.status, result.stdout + result.stderr).to.equal(0);
      expect(result.stdout).to.include(`DEPLOY GATE: PASS for ${c.sha}`);
      const log = readLog(c);
      expect(log).to.match(/^aws .*sts/m);
      expect(log).to.match(/^docker build /m);
   });

   it('builds from a snapshot of the gated commit: tag from that sha, context is stdin, ignored and untracked files stay out', () => {
      const c = makeCase({ deploy: true });
      writeRecord(c);
      // Present in the working tree at deploy time, but not part of the commit.
      fs.writeFileSync(path.join(c.repo, 'ignored.txt'), 'x\n');
      fs.mkdirSync(path.join(c.repo, 'release-gate'));
      fs.writeFileSync(path.join(c.repo, 'release-gate', 'record.json'), '{}');
      const result = deploy(c);
      expect(result.status, result.stdout + result.stderr).to.equal(0);
      const build = readLog(c).split('\n').find(line => line.startsWith('docker build '));
      expect(build).to.match(new RegExp(`^docker build --platform linux/amd64 --no-cache -t ds2-prod-backend:\\d{8}-\\d{6}-${c.sha.slice(0, 7)} -$`));
      const files = contextFiles(c);
      expect(files).to.include('tracked.txt');
      expect(files).to.include('deploy.sh');
      expect(files).not.to.include('ignored.txt');
      expect(files.filter(f => f.startsWith('release-gate'))).to.deep.equal([]);
   });

   it('gates and builds the checkout the script lives in, not the directory it was started from', () => {
      const c = makeCase({ deploy: true });
      writeRecord(c);
      const elsewhere = path.join(c.dir, 'elsewhere');
      fs.mkdirSync(elsewhere);
      fs.writeFileSync(path.join(elsewhere, 'caller-file.txt'), 'x\n');
      const result = deploy(c, elsewhere);
      expect(result.status, result.stdout + result.stderr).to.equal(0);
      expect(result.stdout).to.include(`DEPLOY GATE: PASS for ${c.sha}`);
      const files = contextFiles(c);
      expect(files).to.include('tracked.txt');
      expect(files).not.to.include('caller-file.txt');
   });

   it('started by a relative path with a competing CDPATH entry, gates and builds its own checkout', () => {
      const c = makeCase({ deploy: true });
      writeRecord(c);
      makeDecoy(c);
      const result = spawnSync('/bin/bash', ['repo/deploy.sh'], { cwd: c.dir, env: { ...c.env, CDPATH: c.decoyRoot }, encoding: 'utf8' });
      expect(result.status, result.stdout + result.stderr).to.equal(0);
      expect(result.stdout).to.include(`DEPLOY GATE: PASS for ${c.sha}`);
      const build = readLog(c).split('\n').find(line => line.startsWith('docker build '));
      expect(build).to.include(`-${c.sha.slice(0, 7)} -`);
      const files = contextFiles(c);
      expect(files).to.include('tracked.txt');
      expect(files).not.to.include('decoy-file.txt');
   });

   it('refuses, before any aws or docker call, a checkout that only looks clean through a replace ref', () => {
      const c = makeCase({ deploy: true });
      writeRecord(c);
      plantReplaceRef(c);
      const result = deploy(c);
      expect(result.status).to.equal(1);
      expect(result.stdout + result.stderr).to.match(/working tree is not clean.*evil\.txt/);
      expect(result.stdout + result.stderr).to.include('Refusing to deploy');
      expect(readLog(c)).to.equal('');
      expect(fs.existsSync(c.stubContext)).to.equal(false);
   });

   it('archives the real tree of the gated commit even when a replace ref exists for another object', () => {
      const c = makeCase({ deploy: true });
      writeRecord(c);
      // A replace ref for the tracked.txt blob: the working tree still holds the real file, so the checkout is
      // clean, but a git that follows replace refs would put the other bytes into the archive.
      const blob = git(c.repo, 'rev-parse', 'HEAD:tracked.txt');
      const fake = spawnSync('git', ['hash-object', '-w', '--stdin'], { cwd: c.repo, env: baseEnv(), input: 'REPLACED\n', encoding: 'utf8' }).stdout.trim();
      git(c.repo, 'replace', blob, fake);
      const result = deploy(c);
      expect(result.status, result.stdout + result.stderr).to.equal(0);
      const extract = path.join(c.dir, 'extract');
      fs.mkdirSync(extract);
      expect(spawnSync('tar', ['-xf', c.stubContext, '-C', extract]).status).to.equal(0);
      expect(fs.readFileSync(path.join(extract, 'tracked.txt'), 'utf8')).to.equal('tracked\n');
   });

   it('does not build when the gate fails, even if aws and docker would succeed', () => {
      const c = makeCase({ deploy: true });
      writeRecord(c, { overall_pass: false });
      const result = deploy(c);
      expect(result.status).to.equal(1);
      expect(readLog(c)).to.equal('');
      expect(fs.existsSync(c.stubContext)).to.equal(false);
   });
});

describe('check-gate.sh (newest run per check name decides)', function () {
   this.timeout(60000);
   const FRONTEND_SHA = 'c'.repeat(40);

   const checkGate = c => {
      c.env.FRONTEND_REQUIRED_CHECKS = 'unit';
      return bash(c, 'check-gate.sh', [c.sha, FRONTEND_SHA]);
   };
   const greenCase = () => {
      const c = makeCase();
      writeRecord(c);
      return c;
   };

   it('passes when every required check is green', () => {
      const c = greenCase();
      const result = checkGate(c);
      expect(result.out).to.include('GATE: PASS');
      expect(result.status).to.equal(0);
   });

   it('ignores an older cancelled run when a newer run of the same name succeeded', () => {
      const c = greenCase();
      c.env.FAKE_CHECK_RUNS = JSON.stringify([run(10, 'unit', 'completed', 'cancelled'), ...GREEN.map(r => ({ ...r, id: r.id + 100 }))]);
      const result = checkGate(c);
      expect(result.out).to.include('GATE: PASS');
      expect(result.out).not.to.include('cancelled');
      expect(result.status).to.equal(0);
   });

   it('fails when the newest run is cancelled even though an older run succeeded', () => {
      const c = greenCase();
      c.env.FAKE_CHECK_RUNS = JSON.stringify([...GREEN, run(500, 'drift', 'completed', 'cancelled')]);
      const result = checkGate(c);
      expect(result.status).to.equal(1);
      expect(result.out).to.match(/drift\s+completed \/ cancelled\s+FAIL/);
      expect(result.out).to.include('GATE: FAIL');
   });

   it('still fails a missing required check', () => {
      const c = greenCase();
      c.env.FAKE_CHECK_RUNS = JSON.stringify(without('drift'));
      const result = checkGate(c);
      expect(result.status).to.equal(1);
      expect(result.out).to.match(/drift\s+required check missing\s+FAIL/);
   });

   it('still fails when the local gate record is missing', () => {
      const c = makeCase();
      const result = checkGate(c);
      expect(result.status).to.equal(1);
      expect(result.out).to.match(/record missing/);
   });

   it('adds BACKEND_REQUIRED_CHECKS to the three defaults and never replaces them', () => {
      const c = greenCase();
      c.env.BACKEND_REQUIRED_CHECKS = 'unit';
      c.env.FAKE_CHECK_RUNS = JSON.stringify(without('drift'));
      const result = checkGate(c);
      expect(result.status).to.equal(1);
      expect(result.out).to.match(/drift\s+required check missing\s+FAIL/);
   });

   it('fails closed when status or conclusion has the wrong type (single-element arrays must not read as completed / success)', () => {
      const c = greenCase();
      c.env.FAKE_CHECK_RUNS = JSON.stringify(replace('drift', { ...run(3, 'drift'), status: ['completed'], conclusion: ['success'] }));
      const result = checkGate(c);
      expect(result.status).to.equal(1);
      expect(result.out).to.match(/check-runs request failed/);
      expect(result.out).not.to.include('GATE: PASS');
   });

   it('fails when the commit lookup returns a different valid 40-hex sha (full sha asked for)', () => {
      const c = greenCase();
      c.env.FAKE_COMMIT_SHA = 'd'.repeat(40);
      const result = checkGate(c);
      expect(result.status).to.not.equal(0);
      expect(result.out).to.match(/commit not found \/ API call failed\s+FAIL/);
      expect(result.out).not.to.include('GATE: PASS');
   });

   it('fails when the commit lookup returns a sha that does not start with the short sha asked for', () => {
      const c = greenCase();
      c.env.FAKE_COMMIT_SHA = c.sha[0] === 'd' ? 'e'.repeat(40) : 'd'.repeat(40);
      const result = bash(c, 'check-gate.sh', [c.sha.slice(0, 12), FRONTEND_SHA]);
      expect(result.status).to.not.equal(0);
      expect(result.out).not.to.include('GATE: PASS');
   });

   it('accepts an upper-case short sha when the lookup returns the full sha that starts with it', () => {
      const c = greenCase();
      c.env.FRONTEND_REQUIRED_CHECKS = 'unit';
      c.env.FAKE_COMMIT_SHA = c.sha;
      c.env.FAKE_COMMIT_SHA_FOR = c.sha.slice(0, 12).toUpperCase();
      const result = bash(c, 'check-gate.sh', [c.sha.slice(0, 12).toUpperCase(), FRONTEND_SHA]);
      expect(result.out).to.include('GATE: PASS');
      expect(result.status).to.equal(0);
   });

   it('uses its own checkout when started by a relative path with a competing CDPATH entry', () => {
      const c = greenCase();
      makeDecoy(c);
      c.env.FRONTEND_REQUIRED_CHECKS = 'unit';
      const result = bashRelative(c, 'scripts/release/check-gate.sh', [c.sha, FRONTEND_SHA]);
      expect(result.out).to.include('GATE: PASS');
      expect(result.status).to.equal(0);
   });

   describe('with gh absent (public API through curl)', () => {
      const curlCase = () => {
         const c = greenCase();
         c.env.PATH = noGhPath(c, { curl: true });
         return c;
      };

      it('passes when every required check is green', () => {
         const c = curlCase();
         const result = checkGate(c);
         expect(result.out).to.include('GATE: PASS');
         expect(result.status).to.equal(0);
         expect(readCurlLog(c)).to.include(`https://api.github.com/repos/Jon-k-1232/DS2_Backend/commits/${c.sha}/check-runs?per_page=100`);
         expect(readCurlLog(c)).to.include(`https://api.github.com/repos/Jon-k-1232/DS2_Frontend/commits/${FRONTEND_SHA}/check-runs?per_page=100`);
      });

      it('fails when a required check is red', () => {
         const c = curlCase();
         c.env.FAKE_CHECK_RUNS = JSON.stringify(replace('drift', run(3, 'drift', 'completed', 'failure')));
         const result = checkGate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/drift\s+completed \/ failure\s+FAIL/);
      });

      it('looks the backend commit up once and reuses the resolved sha for the record', () => {
         const c = curlCase();
         const result = checkGate(c);
         expect(result.status).to.equal(0);
         const lookups = readCurlLog(c).split('\n').filter(url => url === `https://api.github.com/repos/Jon-k-1232/DS2_Backend/commits/${c.sha}`);
         expect(lookups).to.have.lengthOf(1);
      });

      it('fails when the commit lookup returns a different valid 40-hex sha', () => {
         const c = curlCase();
         c.env.FAKE_COMMIT_SHA = 'd'.repeat(40);
         const result = checkGate(c);
         expect(result.status).to.not.equal(0);
         expect(result.out).to.match(/commit not found \/ API call failed\s+FAIL/);
         expect(result.out).not.to.include('GATE: PASS');
      });

      it('fails when status or conclusion has the wrong type', () => {
         const c = curlCase();
         c.env.FAKE_CHECK_RUNS = JSON.stringify(replace('drift', { ...run(3, 'drift'), status: ['completed'], conclusion: ['success'] }));
         const result = checkGate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/check-runs request failed/);
         expect(result.out).not.to.include('GATE: PASS');
      });

      it('fails when curl fails', () => {
         const c = curlCase();
         c.env.FAKE_CURL_FAIL = '1';
         const result = checkGate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.include('GATE: FAIL');
      });

      it('fails when the commit lookup prints valid commit JSON and HTTP 200 but curl then exits non-zero', () => {
         const c = curlCase();
         c.env.FAKE_CURL_EXIT_COMMIT = '18';
         const result = checkGate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.include('GATE: FAIL');
         expect(result.out).not.to.include('GATE: PASS');
         expect(result.out).to.match(/commit not found \/ API call failed\s+FAIL/);
         // The record is not read for a sha whose lookup failed, so the orchestrator cannot report PASS.
         expect(result.out).to.match(/local gate\s+release-gate\/<sha>\.json\s+backend sha could not be resolved\s+FAIL/);
      });

      it('fails when a check-runs page is complete and HTTP 200 but curl then exits non-zero', () => {
         const c = curlCase();
         c.env.FAKE_CURL_EXIT_RUNS = '18';
         const result = checkGate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/check-runs request failed/);
         expect(result.out).not.to.include('GATE: PASS');
      });

      it('fails when the body is malformed JSON', () => {
         const c = curlCase();
         c.env.FAKE_CURL_MALFORMED = '1';
         const result = checkGate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/check-runs request failed/);
      });

      it('fails when the body is valid JSON followed by a raw NUL byte', () => {
         const c = curlCase();
         c.env.FAKE_CURL_NUL_RUNS = '1';
         const result = checkGate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.include('GATE: FAIL');
      });

      it('fails on a terminal 3xx with a valid body', () => {
         const c = curlCase();
         c.env.FAKE_CURL_STATUS_RUNS = '301';
         const result = checkGate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.include('GATE: FAIL');
      });

      it('fails when total_count changes between pages', () => {
         const c = curlCase();
         const [unit, integration, drift] = GREEN;
         c.env.FAKE_CURL_PAGES = JSON.stringify([{ total_count: 3, check_runs: [unit, integration] }, { total_count: 4, check_runs: [drift] }]);
         const result = checkGate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/check-runs request failed/);
      });

      it('fails when neither gh nor curl is available', () => {
         const c = greenCase();
         c.env.PATH = noGhPath(c, { curl: false });
         const result = checkGate(c);
         expect(result.status).to.equal(1);
         expect(result.out).to.match(/no signed-in gh and no curl/);
      });
   });
});
