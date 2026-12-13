'use strict';
// Run a copy of the gate against synthetic inputs and stub executables only.
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const release = path.resolve(__dirname, '../../scripts/release');
const endpoint = 'http://127.0.0.1:19000';
const stub = `#!/bin/bash
set -eu
case "\${0##*/}" in
   node)
      if [[ "$1" == -v ]]; then echo v24.0.0; else exec "$TEST_NODE" "$@"; fi ;;
   lsof)
      [[ "$*" == *":$BUSY_PORT "* ]] || exit 1
      echo "ssh 123 test 5u IPv4 0 0t0 TCP 127.0.0.1:$BUSY_PORT (LISTEN)" ;;
   docker)
      echo "docker $*" >> calls
      case "$1" in
         context) echo unix:///fixture.sock ;;
         run)
            [[ "$*" == *"ds2-gate=1"* ]]
            for arg in "$@"; do
               case "$arg" in ds2-gate-run=*) echo "\${arg#*=}" > "$4";; esac
            done
            if [[ "$4" == ds2-gate-pg-* ]]; then
               [[ "$POSTGRES_PASSWORD" == 'fixture db' ]]
            else
               [[ "$MINIO_ROOT_USER" == fixture-id && "$MINIO_ROOT_PASSWORD" == 'fixture store' ]]
            fi ;;
         container) cat "$5" ;;
         rm) unlink "$4" ;;
         exec)
            case "$*" in
               *pg_restore*)
                  [[ "$2" == -i && "$*" == *"--no-owner --no-privileges"* ]]
                  read -r db
                  [[ "$*" == *"-d $db "* ]]
                  if [[ "$db" == ds2_local && -n "$RESTORE_LOG" ]]; then
                     echo "$RESTORE_LOG" >&2
                     exit 1
                  fi ;;
               *psql*) echo "$ROWS" ;;
            esac ;;
      esac ;;
   curl) [[ "$*" == *"${endpoint}/minio/health/ready"* ]] ;;
   aws)
      if [[ "$1" == --version ]]; then echo aws-cli/2.30; exit; fi
      [[ "$1" == --endpoint-url && "$2" == "${endpoint}" && -z "\${AWS_PROFILE+x}" ]]
      [[ "$AWS_ACCESS_KEY_ID" == fixture-id && "$AWS_SECRET_ACCESS_KEY" == 'fixture store' && "$AWS_DEFAULT_REGION" == us-east-1 ]]
      echo "aws $*" >> calls
      if [[ "$4" == sync && "$FAIL_SYNC" == 1 ]]; then exit 1; fi ;;
   psql) [[ "\${GATE_USE_EXISTING_SERVICES:-}" == 1 || "$PGPASSWORD" == 'fixture db' ]] ;;
   git) if [[ "$1" == rev-parse ]]; then echo fixture; fi ;;
   npm)
      echo "unit \${S3_ENDPOINT:-file} $AWS_PROFILE" >> calls
      if [[ "\${INTERRUPT:-}" == 1 ]]; then kill -INT "$PPID"; exit 130; fi
      echo '{"passing":1,"failing":0,"pending":0}' > "$GATE_RESULT_FILE" ;;
esac
`;

function run(overrides = {}) {
   const root = fs.mkdtempSync(path.join(os.tmpdir(), 'gate services-'));
   const write = (file, data) => fs.writeFileSync(path.join(root, file), data, { mode: 0o700 });
   try {
      for (const dir of ['scripts/release', 'node_modules', 'bin', 'seed data/minio/prefix']) {
         fs.mkdirSync(path.join(root, dir), { recursive: true });
      }
      for (const tool of ['node', 'docker', 'aws', 'curl', 'lsof', 'psql', 'git', 'npm']) write('bin/' + tool, stub);
      for (const file of ['gate-services.sh', 'build-gate-record.js']) {
         fs.copyFileSync(path.join(release, file), path.join(root, 'scripts/release', file));
      }
      // Keep the stubs ahead of Homebrew even on a machine with Docker installed.
      const gate = fs.readFileSync(path.join(release, 'run-local-gate.sh'), 'utf8');
      write('scripts/release/run-local-gate.sh', gate.replace(/^export PATH=.*$/m, 'export PATH="$PWD/bin:/usr/bin:/bin"'));
      write('scripts/release/run-integration.sh', `
         echo "integration \${S3_ENDPOINT:-file}" >> calls
         mkdir -p "$RESULTS_DIR"
         printf 'fixture\\tlocal\\t1\\t0\\t0\\t0\\t1\\n' > "$RESULTS_DIR/results.tsv"`);
      for (const kind of ['local', 'clean', 'scenarios']) {
         write('seed data/ds2_' + kind + '.dump', 'ds2_' + kind + '\n');
         write('.env.' + kind, `DB_DEV_HOST=127.0.0.1
S3_ENDPOINT=http://127.0.0.1:9000
DATABASE_PASSWORD="fixture db"
S3_ACCESS_KEY_ID=fixture-id
S3_SECRET_ACCESS_KEY='fixture store'
S3_BUCKET_NAME=ds2-${kind}
`);
      }
      write('calls', '');
      const env = { HOME: root, TMPDIR: root, TEST_NODE: process.execPath, PATH: root + '/bin:/usr/bin:/bin',
         GATE_SEED_DIR: root + '/seed data', AWS_PROFILE: 'outside', ROWS: '39001', BUSY_PORT: '', RESTORE_LOG: '', FAIL_SYNC: '0', ...overrides };
      const result = spawnSync('/bin/bash', ['scripts/release/run-local-gate.sh'], { cwd: root, env, encoding: 'utf8', timeout: 10000 });
      if (result.error) throw result.error;
      const calls = fs.readFileSync(path.join(root, 'calls'), 'utf8');
      const output = result.stdout + result.stderr;
      assert.doesNotMatch(output + calls, /fixture db|fixture-id|fixture store/);
      return { status: result.status, calls, output };
   } finally {
      fs.rmSync(root, { recursive: true, force: true });
   }
}

const known = `pg_restore: error: could not execute query: ERROR:  insert or update on table "ai_category_training_examples" violates foreign key constraint "example_fkey"
DETAIL:  Key (id)=(1) is not present in table "entries".
Command was: ALTER TABLE ONLY public.ai_category_training_examples
    ADD CONSTRAINT example_fkey FOREIGN KEY (id) REFERENCES public.entries(id);
pg_restore: warning: errors ignored on restore: 1`;

describe('local gate services (offline)', function () {
   this.timeout(30000);

   it('streams the dumps, seeds bucket prefixes and cleans up after both suites', () => {
      const { status, calls, output } = run({ RESTORE_LOG: known });
      assert.equal(status, 0, output);
      assert.match(calls, /127\.0\.0\.1:5433:5432 .*postgres:17/);
      assert.equal(calls.match(/pg_restore/g).length, 3);
      assert.match(calls, /127\.0\.0\.1:19000:9000 .*cgr\.dev\/chainguard\/minio:latest server \/data/);
      assert.match(calls, /s3 sync .*seed data\/minio\/ s3:\/\/ds2-local\//);
      assert.ok(calls.includes(`unit ${endpoint} outside\nintegration ${endpoint}\n`));
      assert.match(calls, /docker rm -f -v ds2-gate-minio-\d+/);
      assert.match(calls, /docker rm -f -v ds2-gate-pg-\d+/);
   });

   it('refuses a remote shell endpoint before overriding it, and names a busy listener', () => {
      for (const [env, message] of [[{ S3_ENDPOINT: 'http://localhost@remote.invalid' }, /not a loopback/], [{ BUSY_PORT: '5433' }, /5433.*ssh.*123/]]) {
         const result = run(env);
         assert.equal(result.status, 2, result.output);
         assert.match(result.output, message);
         assert.equal(result.calls, '');
      }
   });

   it('rejects a mixed restore log and a short dataset before starting MinIO', () => {
      for (const env of [{ RESTORE_LOG: 'pg_restore: error: disk full\n' + known }, { ROWS: '39000' }]) {
         const result = run(env);
         assert.equal(result.status, 2, result.output);
         assert.match(result.calls, /docker rm -f -v ds2-gate-pg-/);
         assert.doesNotMatch(result.calls, /cgr\.dev\/chainguard\/minio:latest|unit /);
      }
   });

   it('cleans up both containers when seeding fails', () => {
      const result = run({ FAIL_SYNC: '1' });
      assert.equal(result.status, 2, result.output);
      assert.equal(result.calls.match(/docker rm -f -v/g).length, 2);
      assert.doesNotMatch(result.calls, /unit /);
   });

   it('stops before integration and cleans up on SIGINT', () => {
      const result = run({ INTERRUPT: '1' });
      assert.equal(result.status, 130, result.output);
      assert.equal(result.calls.match(/docker rm -f -v/g).length, 2);
      assert.doesNotMatch(result.calls, /integration /);
   });

   it('leaves existing services alone in diagnostic mode', () => {
      const result = run({ GATE_USE_EXISTING_SERVICES: '1' });
      assert.equal(result.status, 0, result.output);
      assert.equal(result.calls, 'unit file outside\nintegration file\n');
   });
});
