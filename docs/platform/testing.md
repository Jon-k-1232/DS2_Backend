# Testing and the deploy gate

A deploy needs **both** gates green: GitHub Actions CI on the exact commit, and the local release gate on the mac mini for the same backend commit. `scripts/release/check-gate.sh` checks both.

## What runs in CI (`.github/workflows/ci.yml`)

CI runs on every push to any branch and on every pull request. It uses synthetic data and fake credentials only. Node comes from `.nvmrc` (24).

| Job | What it does |
|---|---|
| `unit` | `npm ci`, `npm run test:unit`. No database. Specs that need a database or the private `../DS2_Lambdas` repo skip themselves: `test/lambda/payment-durability.spec.js` and `test/endpoints/pendingPayments/review-upload-extension.spec.js` print a SKIPPED message when that repo is absent. |
| `integration-synthetic` | Starts Postgres 17 (127.0.0.1:5433, user `ds2`) and MinIO (127.0.0.1:9000) as service containers. `scripts/ci/write-env.sh` writes fake `.env.local`, `.env.scenarios` and `.env.clean`. `scripts/ci/build-databases.sh` builds `ds2_local` and `ds2_clean`, `scripts/ci/ensure-buckets.js` creates the three buckets, and `scripts/release/run-integration.sh ci` runs every integration spec except the ones listed in `test/integration/CI_EXCLUDED.md`, one mocha process per spec. |
| `drift` | Builds `ds2_scenarios` with `scripts/scenarios/reset.js` and runs `scripts/drift-check.js` against it. Fails if `drift` is not 0. |

The excluded specs need the production copy of account 1 (user 21, its storage keys and its history). `test/integration/CI_EXCLUDED.md` lists each one with the reason.

## What runs in the local gate (`scripts/release/run-local-gate.sh`)

Run `bash scripts/release/run-local-gate.sh` on the mac mini from a clean checkout of the commit to deploy. Have Docker running locally, with AWS CLI v2, `psql`, `lsof` and `curl` on PATH. Keep the three sandbox env files in the checkout. **Free loopback ports 5433 and 19000 first**, including stopping any SSH tunnel holding 5433. The gate identifies listeners and exits without stopping them.

The gate uses `cgr.dev/chainguard/minio:latest` by default. Set `GATE_MINIO_IMAGE` to override it. Both `postgres:17` and the selected MinIO image must already be available locally or allow anonymous pulls. If the Docker credential helper is locked over SSH, pull each missing image once with `DOCKER_CONFIG` pointing to a temporary directory whose only file is a `config.json` containing `{"auths":{}}`.

Each run starts disposable Postgres 17 on `127.0.0.1:5433` and MinIO on `127.0.0.1:19000`. Both use the sandbox credentials from `.env.local`. The gate overrides the file's MinIO port for the suites. No NAS connection is needed. The gate removes both containers and their anonymous volumes on success, failure or interruption. Changes to the databases and objects disappear with them. The seed and gate record remain on disk.

To run one command with the same disposable services and loopback checks, use `scripts/release/with-gate-services.sh ./node_modules/.bin/mocha --require test/setup.js test/integration/tracker-excel-end-to-end.integration.spec.js --exit`. The helper defaults `DS2_ENV_FILE` to `.env.local` and validates any override. It tears down both services on exit and returns the command’s status without writing a gate record.

### Local seed

Keep the private seed outside the checkout at `~/ds2-gate-seed`, or set `GATE_SEED_DIR` to another directory containing the dumps and `minio/`.

```text
~/ds2-gate-seed/
  ds2_local.dump
  ds2_clean.dump
  ds2_scenarios.dump
  minio/
    James_F__Kimmel___Associates/
      ...
```

To refresh the seed from a known-good **local sandbox**, pause writes and set `new_seed` to a new private directory. With PostgreSQL 17 client tools and sandbox credentials, dump each database and copy the local bucket (`S3_BUCKET_NAME`) from the sandbox MinIO.

```bash
mkdir -p "$new_seed/minio"
for db in ds2_local ds2_clean ds2_scenarios; do
   pg_dump -h 127.0.0.1 -p 5433 -U ds2 -Fc -f "$new_seed/$db.dump" "$db"
done
aws --endpoint-url http://127.0.0.1:9000 s3 sync "s3://$S3_BUCKET_NAME/" "$new_seed/minio/"
```

The local snapshot must have more than 39,000 rows in `customer_transactions`. Preserve object prefixes directly under `minio/`. The clean-room and scenario buckets start empty. Free port 5433 again and verify with `GATE_SEED_DIR="$new_seed" bash scripts/release/run-local-gate.sh` before replacing the old seed.

For diagnosis only, `GATE_USE_EXISTING_SERVICES=1 bash scripts/release/run-local-gate.sh` uses the existing sandbox services and skips startup, seeding and teardown. Those services retain test changes. Both modes use the same checks, suites and record format.

### Checks and results

- The gate puts `/opt/homebrew/opt/node@24/bin` first on `PATH` and stops unless `node -v` is v24.
- It refuses to run if `.env.local`, `.env.scenarios`, `.env.clean` or the shell environment names a non-loopback database host or S3 endpoint.
- It refuses to run with uncommitted changes because the record is for one commit.
- It runs the unit suite, then **all** integration specs, including the CI-excluded ones, through the same `scripts/release/run-integration.sh` CI uses. That script selects `.env.scenarios` for specs that use `_scenario` or `_path-matrix`, `.env.clean` for `clean-room-regression` and `.env.local` for the rest.
- It writes `release-gate/<sha>.json` (gitignored) with per-spec passing, failing and pending counts and an overall `overall_pass`, and exits non-zero on any failure.

A suite that ends with no passing test (everything skipped) counts as a failure in both CI and the gate.

## Before a deploy

```
bash scripts/release/run-local-gate.sh                   # on the mac mini, at the backend commit
bash scripts/release/check-gate.sh <backend_sha> <frontend_sha>
```

`check-gate.sh` uses `gh api` (or the public API through `curl`, see "Deploy gate") to confirm that, for both SHAs (Jon-k-1232/DS2_Backend and Jon-k-1232/DS2_Frontend), the newest GitHub Actions run of each check name (the highest run id) concluded `success`, that the backend has `unit`, `integration-synthetic` and `drift`, and that `release-gate/<backend_sha>.json` exists with `overall_pass: true`. It prints a PASS/FAIL table and exits non-zero on FAIL. Set `FRONTEND_REQUIRED_CHECKS` to a comma list of frontend job names to require specific checks there.

## Deploy gate

Right after its banner `deploy.sh` clears `CDPATH`, changes into its own checkout (the directory the script lives in, not the directory you started it from), turns git's replace refs off (`GIT_NO_REPLACE_OBJECTS=1`, kept for the rest of the script), resolves `SHA=$(git rev-parse HEAD)` once and runs `bash scripts/release/require-deploy-gate.sh --sha "$SHA"`. This happens before any AWS or docker command. The deploy stops unless all of these hold:

- HEAD equals the gated commit (`--sha`).
- The working tree is clean at the time of the check (`git status --porcelain` prints nothing; gitignored files do not count).
- That commit exists on GitHub (Jon-k-1232/DS2_Backend) and the newest GitHub Actions run (highest check run id, app `github-actions`) of each of `unit`, `integration-synthetic` and `drift` is completed and `success`. An older run of the same name (for example a cancelled duplicate) does not matter, a newer run that is not green fails the gate, and a same-named check from another app does not count. `check-gate.sh` uses the same rule (`scripts/release/lib-checks.sh`). `unit`, `integration-synthetic` and `drift` are always required: `BACKEND_REQUIRED_CHECKS` (a comma list) can only add further required names, it cannot remove or replace these three.
- The local release-gate record `release-gate/<full sha>.json` exists, its `sha` is exactly that sha and its `overall_pass` is exactly `true`. Set `RELEASE_GATE_DIR` to read it from somewhere else.

The gate does not re-run any tests: it reads the CI results and the local record for that commit. To make sure what ships is that commit, `deploy.sh` builds the image from `git archive` of it (`git archive --format=tar "$SHA" | docker build ... -`), not from the working tree. Edits made after the check, untracked files and gitignored directories (`release-gate/`, `.env*` files) therefore never reach the image, and the version tag is the timestamp plus the short form of that same sha.

Without a signed-in `gh` (not installed, or `gh auth status` fails), both `require-deploy-gate.sh` and `check-gate.sh` read GitHub's public REST API with `curl` instead (`https://api.github.com/repos/<owner>/<repo>/commits/<sha>/check-runs?per_page=100`; both repos are public, so no token is needed). Each response goes straight from curl into node, which must parse the whole body as JSON (trailing non-whitespace data, including a NUL byte, fails parsing; trailing whitespace is accepted as JSON.parse accepts it) and checks curl's final HTTP status itself: anything outside 200-299 fails, including a 3xx without a `Location` header that curl itself would let through. The check-runs pages are read until the runs collected reach the announced `total_count`; there is no fixed page limit, but a page that adds no runs fails. The code enforces two things: every page it read reports the same `total_count`, and the distinct run ids collected equal that total (a repeated id or a different count fails). It does not promise to catch every change made while paging: a run replaced on a page that was already read, with the total and the later pages unchanged, is not detectable this way. The same newest-run rule applies. A curl failure (including a non-zero curl exit after a complete body), a bad status, malformed or truncated JSON or an inconsistent result set fails the gate. `check-gate.sh` resolves the backend commit once, requires that lookup to succeed, and reads the release-gate record for the sha it resolved.

There is no bypass flag. The environment can only add checks (`BACKEND_REQUIRED_CHECKS`) or move where the local record is read from (`RELEASE_GATE_DIR`); the record is a local file, so the gate protects against deploying by mistake, not against someone who writes a record by hand. The gate fails closed: neither a signed-in `gh` nor `curl`, a failed GitHub call or an unreadable record all fail it. `deploy-backend.sh` is deprecated and exits 1 without doing anything; use `bash deploy.sh`.

To produce the record, run `bash scripts/release/run-local-gate.sh` on the mac mini at the commit to deploy, then copy `release-gate/<sha>.json` next to the repo you deploy from (into its `release-gate/` directory). Push the commit and let CI finish before deploying.

`master` is branch-protected: the required checks are `unit`, `integration-synthetic` and `drift`, admins are included and force pushes are off, so `master` only moves to a commit that passed CI.

## Known limits

- CI does not run the database-backed unit specs (`test/scripts/migration-*.spec.js` and the `test/endpoints/*.integration.spec.js` specs). They skip without Postgres. They run in the local gate.
- Run the gate under Node 24. Under Node 26, `test/endpoints/timeTracking/template-versions.spec.js` can fail with ECONNRESET.
