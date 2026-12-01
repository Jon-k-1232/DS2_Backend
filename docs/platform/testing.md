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

Run it on the mac mini from a clean checkout of the commit to deploy. It:

- puts `/opt/homebrew/opt/node@24/bin` first on `PATH` and stops unless `node -v` is v24;
- refuses to run if `.env.local`, `.env.scenarios` or `.env.clean` (or the shell environment) names a database host that is not loopback, or an S3 endpoint that is not loopback;
- refuses to run with uncommitted changes, because the record is for one commit;
- runs the unit suite, then **all** integration specs, including the CI-excluded ones, through the same `scripts/release/run-integration.sh` CI uses. The spec-to-env-file mapping is one rule in that script: `.env.scenarios` for specs that use `_scenario` or `_path-matrix`, `.env.clean` for `clean-room-regression`, `.env.local` for the rest;
- writes `release-gate/<sha>.json` (gitignored) with per-spec passing, failing and pending counts and an overall `overall_pass`, and exits non-zero on any failure.

A suite that ends with no passing test (everything skipped) counts as a failure in both CI and the gate.

## Before a deploy

```
bash scripts/release/run-local-gate.sh                   # on the mac mini, at the backend commit
bash scripts/release/check-gate.sh <backend_sha> <frontend_sha>
```

`check-gate.sh` uses `gh api` to confirm that every GitHub Actions check run for both SHAs (Jon-k-1232/DS2_Backend and Jon-k-1232/DS2_Frontend) concluded `success`, that the backend has `unit`, `integration-synthetic` and `drift`, and that `release-gate/<backend_sha>.json` exists with `overall_pass: true`. It prints a PASS/FAIL table and exits non-zero on FAIL. Set `FRONTEND_REQUIRED_CHECKS` to a comma list of frontend job names to require specific checks there.

## Known limits

- CI does not run the database-backed unit specs (`test/scripts/migration-*.spec.js` and the `test/endpoints/*.integration.spec.js` specs). They skip without Postgres. They run in the local gate.
- Run the gate under Node 24. Under Node 26, `test/endpoints/timeTracking/template-versions.spec.js` can fail with ECONNRESET.
