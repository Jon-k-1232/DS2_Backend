# Integration specs excluded from CI

GitHub Actions builds `ds2_local` from the schema snapshot and the forward migrations only. It has fixture account 9001 and **no account 1**, no user 21 (`admin@jimkimmel.com`) and no production S3 objects. The specs below need that production copy, so CI skips them. They still run in the local release gate (`scripts/release/run-local-gate.sh`), where `ds2_local` is the real copy.

`scripts/release/run-integration.sh` reads this table: every row whose first cell is a backticked spec file name is skipped in `ci` mode. Keep the first column in that form.

| Spec | Why it needs the production copy |
|---|---|
| `performance-H9.integration.spec.js` | Refuses any database but `ds2_local`. Measures account 1's real login JSON and its three largest customers (`customer_jobs` where `account_id = 1`) as user 21. |
| `performance-H10.integration.spec.js` | Same: read-only budgets against account 1's production-scale data on `ds2_local`, as user 21. |
| `review-related-ids.integration.spec.js` | Its `before` hook selects an existing user, customer, job, job type, category and work description from account 1 and asserts they exist. An empty account 1 fails the hook. |
| `coverage-invoices-audit-ar-analytics.integration.spec.js` | Reads account 1's latest completed audit, with its PDF key, as user 21 and exercises the analytics endpoints (client rates, time allocation, WIP aging, job budgets, year-end packet) on account 1's real history. |
| `coverage-payments-pending.integration.spec.js` | Uses user 21 (`superAdmin`) as the real foreign tenant in every cross-tenant check, and one test relies on account 1 owning payment 1. |
| `coverage-jobs-masterdata.integration.spec.js` | Its "account-1 row is untouchable" tests update and delete real account 1 jobs, categories, types and work descriptions and expect the rows to stay unchanged. They need those rows to exist. |
| `coverage-pending-payments-authz.integration.spec.js` | Uploads as user 21 under account 1's real storage slug (`James_F__Kimmel___Associates`) and asserts that account's prefix rules. |
| `coverage-transactions-retainers-writeoffs.integration.spec.js` | Uses user 21 (`superAdmin`) as the real tenant in every cross-tenant check. Without user 21 those requests fail authentication instead of reaching the tenant check. |
| `coverage-downloads-authz.integration.spec.js` | Lists account 1's real templates as user 21 and builds a rename collision from account 1's real name ("James F. Kimmel & Associates") and storage slug. |
| `coverage-timetracking-timesheets.integration.spec.js` | Fetches and replaces the firm-wide `tracker_versions/` template in account 1's real storage namespace as user 21. It needs the real template object and the real tracker catalogs. |
| `tracker-excel-end-to-end.integration.spec.js` | Step 1 downloads the real template byte for byte from account 1's `tracker_versions/` as user 21. A later test also checks that no real account 1 staff name leaks into a rebuilt workbook. |

## Classification counts

110 integration specs in `test/integration`.

| Env file | Database | Specs | Run in CI | Excluded from CI |
|---|---|---|---|---|
| `.env.scenarios` | `ds2_scenarios` (each spec rebuilds it) | 64 | 64 | 0 |
| `.env.clean` | `ds2_clean` | 1 | 1 | 0 |
| `.env.local` | `ds2_local` (fixture account 9001) | 45 | 34 | 11 |
| **Total** | | **110** | **99** | **11** |

How a spec is mapped to an env file (the same rule in CI and in the local gate, in `scripts/release/run-integration.sh`):

- It requires `./_scenario` or `./_path-matrix`, or its name starts with `scenario-` or `path-matrix-`: `.env.scenarios`. That is 34 `scenario-*`, 28 `path-matrix-*`, plus `internal-clients-billing` and `business-deactivation-guards`.
- `clean-room-regression.integration.spec.js`: `.env.clean`.
- Everything else: `.env.local`. `test/setup.js` moves `coverage-account-users-auth-misc` and `review-account-atomicity` onto `ds2_clean` by itself. Account 1 there is the synthetic "Clean Room CPA" seed, so both run in CI.

`review-customer-response.integration.spec.js` sends `accountID: 1` only as a spoofed body field. All of its rows are in account 9001, so it runs in CI.

None of this was executed. If one of the 99 specs fails on the first Actions run for a reason that turns out to need account 1 or user 21, add it to the table above with the reason.
