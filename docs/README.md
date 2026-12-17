# DS2 documentation

**Round 2:** [integrated design](decisions/2026-09-26-owner-requests-2.md), [corrected legacy cutover](platform/billing-entities.md), [Receive payment and true aging](ledger/receipts-and-obligations.md), [H2 oracles](scenarios/H2-receipts-and-aging.md), [H2 results](decisions/2026-09-26-run-H2-results.md). H3 adds [invoice corrections and refunds](ledger/invoice-corrections.md), [hand oracles](scenarios/H3-corrections.md), and [H3 results](decisions/2026-09-26-run-H3-results.md). Its 15 routes bring the index to **207 implemented contracts**. H4 adds [recurring billing](work/recurring-billing.md), [oracles](scenarios/H4-recurring.md) and [results](decisions/2026-09-26-run-H4-results.md). Its nine routes bring the current index to **216 implemented contracts**. H5 adds [honest analytics](invoicing/analytics.md), [oracles](scenarios/H5-honest-analytics.md) and [results](decisions/2026-09-26-run-H5-results.md). Its two read/export routes bring the current index to **218 implemented contracts**. H6 adds [category navigation and bookmark compatibility](platform/workspace-navigation.md), [browser scenarios](scenarios/H6-navigation.md) and [H6 results](decisions/2026-09-26-run-H6-results.md). H7 adds the [combined money lifecycle](scenarios/H7-combined-lifecycle.md), [218-contract path matrix](scenarios/round2-path-matrix.md), [PASS5 evidence](scenarios/RESULTS-PASS5.md) and [H7 results](decisions/2026-09-26-run-H7-results.md). H8 adds [page help](platform/page-help.md), [complete browser/mistake coverage](scenarios/H8-browser-and-help.md), [PASS6 evidence](scenarios/RESULTS-PASS6.md) and [H8 results](decisions/2026-09-26-run-H8-results.md), with no new endpoint contracts. H6/H7/H8 add no endpoint contracts. H9 adds [bounded loading](platform/performance.md), [scenario oracles](scenarios/H9-bounded-loading.md) and [results](decisions/2026-09-26-run-H9-results.md). Its three read endpoints bring the current index to **221 implemented contracts**. H10 adds [batched financial reads](platform/performance.md), [equivalence oracles](scenarios/H10-batched-calculations.md) and [performance/validation results](decisions/2026-09-26-run-H10-results.md), with **no new endpoints or routes**; the index remains **221 contracts**.

Reviewed against the local source; owner decisions 1–6 implemented on 2026-09-25.

For current time pricing, see [per-business increment settings](platform/billing-entities.md#billing-increment) and [worked examples](platform/timesheets-and-ingestion.md#business-time-increments-and-retainer-funding).

Start with the [owner decision record](decisions/2026-09-24-owner-decisions.md), [sent invoice workflow](invoicing/invoices.md) and [run 1 results](decisions/2026-09-24-run-1-results.md). Run 2 adds [retainer events](ledger/retainers-and-prepayments.md) and [duplicate review](ledger/duplicates.md); see [run 2 results](decisions/2026-09-25-run-2-results.md). Run 3 adds [optional credit statements and time-increment validation](decisions/2026-09-25-run-3-results.md) and the [combined five-decision lifecycle](scenarios/16-owner-combined.md). Run 4 adds the deterministic [Audit Record](platform/audit-ledger.md), separate from AI Audit; see [run 4 results](decisions/2026-09-25-run-4-results.md). Run 5 adds readable Client and Full evidence records with verified source downloads; see [run 5 results](decisions/2026-09-25-run-5-results.md). Run 6 collapses archived statement copies and uses plain client verification wording; see [run 6 results](decisions/2026-09-25-run-6-results.md).

DS2 is an account-scoped practice management and billing application. It connects customer and job records, staff time, invoice statements, payments, retainers and receivables. The browser lives in DS2_Frontend, the Express API in DS2_Backend, and the payment-image processor in DS2_Lambdas. This documentation describes their checked-out implementation, including known defects. It does not certify a deployed environment.

## How to read these docs

1. Read [architecture](architecture.md) for the request flow, main records and month-end cycle.
2. Read [ledger conventions](ledger/ledger-conventions.md) before interpreting balances or changing financial records.
3. Open the owning feature guide from the catalog or endpoint index. Its API section defines inputs, responses, role checks and errors. Calculation and edit sections describe what the code actually does.
4. Read [consolidated findings](_review/findings.md) for confirmed inconsistencies and proposed fixes. The four original review files remain historical evidence; their overlapping endpoint totals are superseded here.
5. Run the [scenario catalogue](scenarios/README.md) for hand-written financial oracles and local-only reset instructions. [PASS6](scenarios/RESULTS-PASS6.md) records the H8 full browser and mistake pass after the H9/H10 loading improvements. [PASS5](scenarios/RESULTS-PASS5.md) retains the H7 full regression, both owner rounds and the [combined two-business lifecycle](scenarios/H7-combined-lifecycle.md). Retained [Pass 2 mistake scenarios](scenarios/what-if-and-mistakes.md), [Pass 2 results](scenarios/RESULTS-PASS2.md) and [Pass 1 results](scenarios/RESULTS.md) explain earlier decisions. Pass4's [actual-screen mistakes](scenarios/ui-mistakes.md) and [results](scenarios/RESULTS-PASS4.md) include both readable Audit Record print options and the supplied external browser connection.

Source citations use `path:line`, relative to DS2_Backend. A `../DS2_Frontend/` or `../DS2_Lambdas/` prefix identifies a sibling repository. The original consistency pass inspected assertions without running tests. Subsequent F8–F22 fixes and their executed local regressions are recorded in the [remediation log](_review/fixes-F8-F22.md); affected guides describe the fixed behavior. This is local verification, not deployment evidence.

Every endpoint has exactly one owning **feature** contract. Supporting guides cross-link it. The index repeats only method, path, role and ownership for navigation; it is not a second contract. Some guides abbreviate `A=:accountID`, `U=:userID` and `Q=:queryUserID`; this index expands them.


## H2 added endpoint index

| Method | Path | Role | Owner |
|---|---|---|---|
| GET | `/payments/open-obligations` | Manager/admin | [receipts](ledger/receipts-and-obligations.md) |
| GET | `/payments/receipts` | Manager/admin | [receipts](ledger/receipts-and-obligations.md) |
| POST | `/payments/receipts` | Manager/admin | [receipts](ledger/receipts-and-obligations.md) |
| GET | `/payments/receipts/:receiptID` | Manager/admin | [receipts](ledger/receipts-and-obligations.md) |
| POST | `/payments/receipts/:receiptID/applications/:applicationID/correct` | Admin | [receipts](ledger/receipts-and-obligations.md) |
| POST | `/payments/receipts/:receiptID/cancellations` | Admin | [receipts](ledger/receipts-and-obligations.md) |
| POST | `/payments/receipts/:receiptID/exceptions` | Admin | [receipts](ledger/receipts-and-obligations.md) |
| POST | `/payments/receipts/:receiptID/reversals` | Admin | [receipts](ledger/receipts-and-obligations.md) |
| POST | `/payments/receipts/:receiptID/resolve` | Admin | [receipts](ledger/receipts-and-obligations.md) |
| GET | `/credits` | Manager/admin | [receipts](ledger/receipts-and-obligations.md) |
| GET | `/credits/transfers` | Manager/admin | [receipts](ledger/receipts-and-obligations.md) |
| POST | `/credits/transfers` | Admin | [receipts](ledger/receipts-and-obligations.md) |
| GET | `/billing-entities/cutover/amendment` | Admin | [business entities](platform/billing-entities.md) |
| POST | `/billing-entities/cutover/amendment` | Admin | [business entities](platform/billing-entities.md) |
| GET | `/billing-entities/cutover/candidates` | Manager/admin | [business entities](platform/billing-entities.md) |

## Frontend route index

The [workspace route index](platform/workspace-navigation.md#navigation) lists all 39 sidebar leaves, role gates, stable record URLs and old-path redirects. Browser navigation changes do not rename the APIs below (221 after H9).

## Document catalog

| Document | Description | Owned endpoints |
|---|---|---:|
| [README.md](README.md) | Reading guide, complete document catalog, router ownership and endpoint index. | — |
| [architecture.md](architecture.md) | Request flow, data relationships, background work, storage and month-end lifecycle. | — |
| [ledger/ledger-conventions.md](ledger/ledger-conventions.md) | Shared signs, rounding, invoice/retainer chains, markers and ledger locks. | 0 |
| [ledger/receipts-and-obligations.md](ledger/receipts-and-obligations.md) | One receipt, immutable applications, held credit, corrections and transfers. | 12 |
| [ledger/invoice-corrections.md](ledger/invoice-corrections.md) | Credit memos, void/rebill, client refunds, protected originals and admin-only actions. | 15 |
| [ledger/payments.md](ledger/payments.md) | Receipts, edits, deletion, NSF reversals and invoice/retainer effects. | 6 |
| [ledger/retainers-and-prepayments.md](ledger/retainers-and-prepayments.md) | Retainer receipt chains, refunds, adjustments, available credit and draws. | 8 |
| [ledger/write-offs-and-adjustments.md](ledger/write-offs-and-adjustments.md) | Write-off posting and lifecycle, with links to work corrections. | 5 |
| [ledger/duplicates.md](ledger/duplicates.md) | Possible duplicate detection, review, dismissal and guarded removal. | 4 |
| [ledger/pending-payments.md](ledger/pending-payments.md) | Payment extraction, review, atomic approval and source-file handling. | 10 |
| [work/recurring-billing.md](work/recurring-billing.md) | Entity-specific recurring plans, period generation, catch-up, reasoned edit/skip and sent locks. | 9 |
| [work/customers.md](work/customers.md) | Customer/contact profiles, recurring settings, statements and deletion rules. | 11 |
| [work/initial-data-and-notifications.md](work/initial-data-and-notifications.md) | Bootstrap payload, role redaction, notifications and read status. | 5 |
| [work/job-categories-and-types.md](work/job-categories-and-types.md) | Category/type catalogs, ownership checks and edit/delete behavior. | 8 |
| [work/jobs.md](work/jobs.md) | Customer jobs, version families, stored totals and lifecycle rules. | 6 |
| [work/quotes.md](work/quotes.md) | Quote records, field handling, account scope and CRUD behavior. | 4 |
| [work/transactions.md](work/transactions.md) | Direct work entry, job totals, retainer funding and billed edit guards. | 7 |
| [work/work-descriptions.md](work/work-descriptions.md) | General work-description catalog and create/update/delete rules. | 4 |
| [invoicing/account-audit.md](invoicing/account-audit.md) | Independent ledger reconciliation, saved audit jobs, narrative and PDFs. | 7 |
| [invoicing/accounts-receivable.md](invoicing/accounts-receivable.md) | Current statement balances, aging buckets, open-charge estimates and CSV. | 2 |
| [invoicing/analytics.md](invoicing/analytics.md) | Issued revenue, work/WIP, applied receipts, cost snapshots, realization, margin and entity reporting. | 14 |
| [invoicing/billing-review.md](invoicing/billing-review.md) | Held work, weekly/pre-invoice review, reprocessing and guarded corrections. | 10 |
| [invoicing/create-invoice-engine.md](invoicing/create-invoice-engine.md) | Signed customer eligibility, credit selection, snapshot inputs and invoice calculations. | 1 |
| [invoicing/invoices.md](invoicing/invoices.md) | Invoice register, frozen detail, exceptions, revisions, history and guarded deletion. | 8 |
| [invoicing/month-end-finalize.md](invoicing/month-end-finalize.md) | The shared generation request, drafts/CSV, final commit and artifacts. | 1 |
| [invoicing/pdf-statements.md](invoicing/pdf-statements.md) | Invoice and customer-statement layout, amounts and pagination. | 0 |
| [platform/accounts-users-auth.md](platform/accounts-users-auth.md) | Google sessions, account settings, users, roles and automation settings. | 12 |
| [platform/billing-entities.md](platform/billing-entities.md) | Business settings, exact tracker mapping, ledger partitioning, legacy cutover and reasoned credit transfers. | 20 |
| [platform/audit-ledger.md](platform/audit-ledger.md) | Deterministic client Audit Record, append-only capture, verification and two immutable PDF types. | 7 |
| [platform/workspace-navigation.md](platform/workspace-navigation.md) | H6 categories, browser routes, redirects, permissions and accessible page patterns. | 0 |
| [platform/operations.md](platform/operations.md) | Health aliases, configuration, migrations, reminders and repair procedures. | 4 |
| [platform/testing.md](platform/testing.md) | CI, the local release gate and the deploy gate. | — |
| [platform/test-targets.md](platform/test-targets.md) | The two local test targets: gate (loopback Postgres and MinIO, release gate) and shared (the LAN test host via `.env.shared`), the start script and the browser suite's loopback port forwards. | — |
| [platform/storage-and-downloads.md](platform/storage-and-downloads.md) | S3 namespaces, key authorization and the generic export downloader. | 1 |
| [platform/time-tracking.md](platform/time-tracking.md) | Tracker upload/history, templates, ownership and notification staff. | 13 |
| [platform/ai-monitoring-runbook.md](platform/ai-monitoring-runbook.md) | AI monitoring: the Admin summary and drill-down endpoints, CloudWatch metrics (EMF), dashboard and alarms (Terraform in `infra/ai-monitoring`, not applied), alarm response, rollback of model and judge settings, the weekly 20-row spot check, and operating notes. | — |
| [platform/timesheets-and-ingestion.md](platform/timesheets-and-ingestion.md) | Holding rows, matching, AI decisions, time pricing and movement to work. | 9 |
| [_review/prod-data-check-2026-11-28.md](_review/prod-data-check-2026-11-28.md) | The fixed app on a local copy of production: rollout rehearsal, balance agreement, data problems vs app adjustments, recommended production order. Part 2: what the code in production gets wrong today. | — |
| [_review/billing-automation-plan-2026-11-28.md](_review/billing-automation-plan-2026-11-28.md) | Accurate billing automation: measured 2026 ingest baseline (KFA billed, AI bills more than people did, wrong jobs) and the phased plan (rules, job resolution, judge model, account explainer, domino guard). | — |
| [_review/model-evaluation-2026-11-28.md](_review/model-evaluation-2026-11-28.md) | Six Bedrock models tested on 100 human-keyed 2025 lines: accuracy, confidence calibration, blockers (no temperature on new models), model selection per task, and where AI gives the billing person time back. | — |
| [_review/job-resolution-replay-2026-11-28.md](_review/job-resolution-replay-2026-11-28.md) | Old vs new tracker job picking replayed on 5,737 real 2026 lines: Kimmel Financial work has no job to go to (needs a business default job type), default business 85% unchanged, holds drop from 47% to 5% with a KFA default. | — |
| [_review/work-type-cleanup-2026-11-28.md](_review/work-type-cleanup-2026-11-28.md) | Work-type cleanup: duplicates, job types filed as work types, personal-time types, confusing groups (Administrative is a catch-all), billable share to clients, with recommendations; regenerate with `scripts/billing-rules/work-type-report.js`. | — |
| [decisions/2026-11-28-billing-rules-and-job-resolution.md](decisions/2026-11-28-billing-rules-and-job-resolution.md) | Phase 1 design: billable boxes per business (KFA bills only checked work types), override with reason, automatic job creation when unambiguous, no closest-job guess. | — |
| [decisions/2026-11-28-billing-period-and-approval.md](decisions/2026-11-28-billing-period-and-approval.md) | Work-through date, late-work flags, statement drafts locked for approval, one-off bills. | — |
| [decisions/2026-11-28-judge-and-bulk-review.md](decisions/2026-11-28-judge-and-bulk-review.md) | Phase 2 design: Bedrock judge for every auto-decision (off/shadow/enforce), grouped Work review with bulk actions, re-check of unbilled lines. | — |
| [decisions/2026-11-28-explainer-prebill-domino.md](decisions/2026-11-28-explainer-prebill-domino.md) | Phase 3b design: account explainer with suggested fixes, pre-bill checks on Create invoices, domino guard (integrity flags block finalize). | — |
| [_review/ux-review-2026-11-27.md](_review/ux-review-2026-11-27.md) | Feature inventory of every page and a UX review (Gemini + browser walkthrough): cross-cutting problems, defects found, ratings and ranked recommendations. | — |
| [_review/findings.md](_review/findings.md) | Verified, deduplicated F1–F39 with severity, evidence, reproduction and fixes. | — |
| [_review/fixes-F8-F22.md](_review/fixes-F8-F22.md) | F8–F22 fixes, red/green evidence, files changed and exact local verification results. | — |
| [_review/findings-ledger.md](_review/findings-ledger.md) | Retained original ledger review notes and earlier helper evidence. | — |
| [_review/findings-work.md](_review/findings-work.md) | Retained original customer, job, catalog and transaction review notes. | — |
| [_review/findings-invoicing.md](_review/findings-invoicing.md) | Retained original invoice, audit, AR, analytics and PDF review notes. | — |
| [_review/findings-platform.md](_review/findings-platform.md) | Retained original auth, tracker, storage, operations and Lambda notes. | — |

## Coverage and ownership

The source contains **223 route contracts** across **37 mounts and 32 router modules**. They include all **135** method/path entries in `test/COVERAGE_MATRIX.md`, plus the twenty-five below, H1’s seventeen entity routes H2’s fifteen routes and H3’s fifteen correction routes, H4’s nine recurring routes and H5’s two reporting routes, H9’s three bounded lookup/register reads and the two Client Work Report routes. Aliases count separately. The retired ALL-method catch-all counts once; implicit Express HEAD/OPTIONS behavior does not add contracts. The health root routes accept both trailing-slash and slashless forms under the current non-strict router settings.

The matrix is a route-reference inventory, not proof that every branch was tested. Its omissions are retained here without editing the matrix or application code. Mount evidence: `src/app.js:124` through the analytics mount at `src/app.js:176`; each owning guide cites its router handlers.

| Method | Route present in source but absent from matrix | Owning document |
|---|---|---|
| PUT | `/account/automations/:accountID/:userID` | [accounts-users-auth.md](platform/accounts-users-auth.md) |
| ALL | `/ai-integration/*` | [timesheets-and-ingestion.md](platform/timesheets-and-ingestion.md) |
| GET | `/api/health/` | [operations.md](platform/operations.md) |
| GET | `/api/health/check` | [operations.md](platform/operations.md) |
| POST | `/auth/google` | [accounts-users-auth.md](platform/accounts-users-auth.md) |
| POST | `/auth/logout` | [accounts-users-auth.md](platform/accounts-users-auth.md) |
| POST | `/auth/renew` | [accounts-users-auth.md](platform/accounts-users-auth.md) |
| GET | `/jobTypes/getSingleJobType/:jobTypeID/:accountID/:userID` | [job-categories-and-types.md](work/job-categories-and-types.md) |
| GET | `/invoices/:invoiceID/history/:accountID/:userID` | [invoices.md](invoicing/invoices.md) |
| POST | `/invoices/:invoiceID/exceptions/:accountID/:userID` | [invoices.md](invoicing/invoices.md) |
| POST | `/invoices/:invoiceID/exceptions/:exceptionID/reverse/:accountID/:userID` | [invoices.md](invoicing/invoices.md) |
| POST | `/invoices/:invoiceID/exceptions/:exceptionID/resolve/:accountID/:userID` | [invoices.md](invoicing/invoices.md) |
| GET | `/retainers/:retainerID/events/:accountID/:userID` | [retainers-and-prepayments.md](ledger/retainers-and-prepayments.md) |
| POST | `/retainers/:retainerID/events/:accountID/:userID` | [retainers-and-prepayments.md](ledger/retainers-and-prepayments.md) |
| GET | `/duplicates/:accountID/:userID` | [duplicates.md](ledger/duplicates.md) |
| POST | `/duplicates/:accountID/:userID` | [duplicates.md](ledger/duplicates.md) |
| POST | `/duplicates/scan/:accountID/:userID` | [duplicates.md](ledger/duplicates.md) |
| POST | `/duplicates/:duplicateID/resolve/:accountID/:userID` | [duplicates.md](ledger/duplicates.md) |
| GET | `/auditRecord/customer/:customerID/:accountID/:userID` | [audit-ledger.md](platform/audit-ledger.md) |
| GET | `/auditRecord/customer/:customerID/:accountID/:userID/verify` | [audit-ledger.md](platform/audit-ledger.md) |
| GET | `/auditRecord/customer/:customerID/:accountID/:userID/records` | [audit-ledger.md](platform/audit-ledger.md) |
| POST | `/auditRecord/customer/:customerID/:accountID/:userID/records` | [audit-ledger.md](platform/audit-ledger.md) |
| GET | `/auditRecord/customer/:customerID/:accountID/:userID/records/:recordID/pdf` | [audit-ledger.md](platform/audit-ledger.md) |
| GET | `/auditRecord/customer/:customerID/:accountID/:userID/records/:recordID/verify` | [audit-ledger.md](platform/audit-ledger.md) |
| GET | `/auditRecord/customer/:customerID/:accountID/:userID/records/:recordID/evidence` | [audit-ledger.md](platform/audit-ledger.md) |

### Router owners

Each router has one primary guide below. The invoice router delegates its calculation-selection, generation and file-download contracts to the named specialized guides. Its register guide links them.

| Mount | Router source | Primary guide |
|---|---|---|
| `/account` | `src/endpoints/account/account-router.js` | [accounts-users-auth.md](platform/accounts-users-auth.md) |
| `/auditRecord` | `src/endpoints/auditRecord/audit-record-router.js` | [audit-ledger.md](platform/audit-ledger.md) |
| `/accountAudit` | `src/endpoints/accountAudit/account-audit-router.js` | [account-audit.md](invoicing/account-audit.md) |
| `/accountsReceivable` | `src/endpoints/accountsReceivable/accounts-receivable-router.js` | [accounts-receivable.md](invoicing/accounts-receivable.md) |
| `/ai-integration` | `src/endpoints/aiIntegration/aiIntegration-router.js` | [timesheets-and-ingestion.md](platform/timesheets-and-ingestion.md) |
| `/analytics` | `src/endpoints/analytics/analytics-router.js` | [analytics.md](invoicing/analytics.md) |
| `/api/health` | `src/endpoints/health/health-router.js` | [operations.md](platform/operations.md) |
| `/auth` | `src/endpoints/auth/auth-router.js` | [accounts-users-auth.md](platform/accounts-users-auth.md) |
| `/billing-entities` | `src/endpoints/billingEntities/entities-router.js` | [billing-entities.md](platform/billing-entities.md) |
| `/billing-review` | `src/endpoints/billingReview/billingReview-router.js` | [billing-review.md](invoicing/billing-review.md) |
| `/duplicates` | `src/endpoints/duplicates/duplicates-router.js` | [duplicates.md](ledger/duplicates.md) |
| `/customer` | `src/endpoints/customer/customer-router.js` | [customers.md](work/customers.md) |
| `/healthz` | `src/endpoints/health/health-router.js` | [operations.md](platform/operations.md) |
| `/initialData` | `src/endpoints/initialData/initialData-router.js` | [initial-data-and-notifications.md](work/initial-data-and-notifications.md) |
| `/invoices` | `src/endpoints/invoice/invoice-router.js` | [invoices.md](invoicing/invoices.md) |
| `/jobCategories` | `src/endpoints/jobCategories/jobCategories-router.js` | [job-categories-and-types.md](work/job-categories-and-types.md) |
| `/jobTypes` | `src/endpoints/jobType/jobType-router.js` | [job-categories-and-types.md](work/job-categories-and-types.md) |
| `/jobs` | `src/endpoints/job/job-router.js` | [jobs.md](work/jobs.md) |
| `/notifications` | `src/endpoints/notifications/notifications-router.js` | [initial-data-and-notifications.md](work/initial-data-and-notifications.md) |
| `/payments` | `src/endpoints/payments/payments-router.js` | [payments.md](ledger/payments.md) |
| `/pending-payments` | `src/endpoints/pendingPayments/pendingPayments-router.js` | [pending-payments.md](ledger/pending-payments.md) |
| `/quotes` | `src/endpoints/quotes/quotes-router.js` | [quotes.md](work/quotes.md) |
| `/recurringCustomer` | `src/endpoints/recurringCustomer/recurringCustomer-router.js` | [customers.md](work/customers.md) |
| `/retainers` | `src/endpoints/retainer/retainer-router.js` | [retainers-and-prepayments.md](ledger/retainers-and-prepayments.md) |
| `/time-tracker-staff` | `src/endpoints/timeTrackerStaff/timeTrackerStaff-router.js` | [time-tracking.md](platform/time-tracking.md) |
| `/time-tracking` | `src/endpoints/timeTracking/timeTracking-router.js` | [time-tracking.md](platform/time-tracking.md) |
| `/timesheets` | `src/endpoints/timesheets/timesheets-router.js` | [timesheets-and-ingestion.md](platform/timesheets-and-ingestion.md) |
| `/transactions` | `src/endpoints/transactions/transactions-router.js` | [transactions.md](work/transactions.md) |
| `/user` | `src/endpoints/user/user-router.js` | [accounts-users-auth.md](platform/accounts-users-auth.md) |
| `/workDescriptions` | `src/endpoints/workDescriptions/workDescriptions-router.js` | [work-descriptions.md](work/work-descriptions.md) |
| `/writeOffs` | `src/endpoints/writeOffs/writeOffs-router.js` | [write-offs-and-adjustments.md](ledger/write-offs-and-adjustments.md) |

## Endpoint index

Roles describe backend access, not frontend visibility:

- **Public**: no DS2 login required. Google login still validates Google identity and the provisioned user.
- **Authenticated**: any active authenticated user, subject to the route's account and row checks.
- **M**: Manager, Admin, Super Admin or legacy Owner.
- **A**: Admin or Super Admin.
- **S**: Super Admin.
- **Self / M**: ordinary users can target themselves; M can target another user in their account. The index names queryUserID when that is the checked segment.
- **Template owner account**: the configured TEMPLATE_OWNER_ACCOUNT_ID, default 1. Nonowner template-list requests return no owner versions.

Account parameters must match the session account; Super Admin is not a cross-account bypass. URL userID is not universally an ownership check. Additional selection, state and file-key restrictions are in the linked contracts. Sources: `src/endpoints/auth/account-scope.js:7`, `src/endpoints/auth/account-scope.js:28`, `src/endpoints/auth/jwt-auth.js:64`, `src/endpoints/timeTracking/timeTracking-router.js:1207`.

| Method | Path | Role | Document |
|---|---|---|---|
| GET | `/auditRecord/customer/:customerID/:accountID/:userID` | A | [audit-ledger.md](platform/audit-ledger.md) |
| GET | `/auditRecord/customer/:customerID/:accountID/:userID/verify` | A | [audit-ledger.md](platform/audit-ledger.md) |
| GET | `/auditRecord/customer/:customerID/:accountID/:userID/records` | A | [audit-ledger.md](platform/audit-ledger.md) |
| POST | `/auditRecord/customer/:customerID/:accountID/:userID/records` | A | [audit-ledger.md](platform/audit-ledger.md) |
| GET | `/auditRecord/customer/:customerID/:accountID/:userID/records/:recordID/pdf` | A | [audit-ledger.md](platform/audit-ledger.md) |
| GET | `/auditRecord/customer/:customerID/:accountID/:userID/records/:recordID/verify` | A | [audit-ledger.md](platform/audit-ledger.md) |
| GET | `/auditRecord/customer/:customerID/:accountID/:userID/records/:recordID/evidence` | A | [audit-ledger.md](platform/audit-ledger.md) |
| GET | `/account/AccountInformation/:accountID/:userID` | A | [accounts-users-auth.md](platform/accounts-users-auth.md#3-api-reference) |
| GET | `/account/automations/:accountID/:userID` | A | [accounts-users-auth.md](platform/accounts-users-auth.md#3-api-reference) |
| PUT | `/account/automations/:accountID/:userID` | A | [accounts-users-auth.md](platform/accounts-users-auth.md#3-api-reference) |
| POST | `/account/createAccount` | S | [accounts-users-auth.md](platform/accounts-users-auth.md#3-api-reference) |
| PUT | `/account/updateAccount` | A | [accounts-users-auth.md](platform/accounts-users-auth.md#3-api-reference) |
| GET | `/accountAudit/audit/:auditID/:accountID/:userID` | S | [account-audit.md](invoicing/account-audit.md#3-api-reference) |
| GET | `/accountAudit/audit/:auditID/pdf/:accountID/:userID` | S | [account-audit.md](invoicing/account-audit.md#3-api-reference) |
| GET | `/accountAudit/customer/:customerID/:accountID/:userID` | S | [account-audit.md](invoicing/account-audit.md#3-api-reference) |
| GET | `/accountAudit/customers/:accountID/:userID` | S | [account-audit.md](invoicing/account-audit.md#3-api-reference) |
| GET | `/accountAudit/job/:jobId/:accountID/:userID` | S | [account-audit.md](invoicing/account-audit.md#3-api-reference) |
| POST | `/accountAudit/run/:accountID/:userID` | S | [account-audit.md](invoicing/account-audit.md#3-api-reference) |
| GET | `/accountAudit/whoami/:accountID/:userID` | S | [account-audit.md](invoicing/account-audit.md#3-api-reference) |
| GET | `/accountsReceivable/aging/:accountID/:userID` | M | [accounts-receivable.md](invoicing/accounts-receivable.md#3-api-reference) |
| GET | `/accountsReceivable/aging/:accountID/:userID/export` | M | [accounts-receivable.md](invoicing/accounts-receivable.md#3-api-reference) |
| ALL | `/ai-integration/*` | Authenticated | [timesheets-and-ingestion.md](platform/timesheets-and-ingestion.md#3-api-reference) |
| GET | `/analytics/billingPerformance/:accountID/:userID` | S | [analytics.md](invoicing/analytics.md#3-api-reference) |
| GET | `/analytics/billingPerformance/:accountID/:userID/export` | S | [analytics.md](invoicing/analytics.md#3-api-reference) |
| GET | `/analytics/clientRates/:accountID/:userID` | S | [analytics.md](invoicing/analytics.md#3-api-reference) |
| GET | `/analytics/clientRates/:accountID/:userID/export` | S | [analytics.md](invoicing/analytics.md#3-api-reference) |
| GET | `/analytics/clientWork/:accountID/:userID` | S | [analytics.md](invoicing/analytics.md#3-api-reference) |
| GET | `/analytics/clientWork/:accountID/:userID/export` | S | [analytics.md](invoicing/analytics.md#3-api-reference) |
| GET | `/analytics/exclusions/:accountID/:userID` | S | [analytics.md](invoicing/analytics.md#3-api-reference) |
| GET | `/analytics/jobBudgets/:accountID/:userID` | S | [analytics.md](invoicing/analytics.md#3-api-reference) |
| POST | `/analytics/rateAgreement/:accountID/:userID` | S | [analytics.md](invoicing/analytics.md#3-api-reference) |
| GET | `/analytics/taxSeasonCapacity/:accountID/:userID` | S | [analytics.md](invoicing/analytics.md#3-api-reference) |
| GET | `/analytics/timeAllocation/:accountID/:userID` | S | [analytics.md](invoicing/analytics.md#3-api-reference) |
| GET | `/analytics/timeAllocation/:accountID/:userID/export` | S | [analytics.md](invoicing/analytics.md#3-api-reference) |
| GET | `/analytics/wipAging/:accountID/:userID` | S | [analytics.md](invoicing/analytics.md#3-api-reference) |
| GET | `/analytics/yearEndPacket/:accountID/:userID` | S | [analytics.md](invoicing/analytics.md#3-api-reference) |
| GET | `/api/health/` | Public | [operations.md](platform/operations.md#3-operational-api-reference) |
| GET | `/api/health/check` | Public | [operations.md](platform/operations.md#3-operational-api-reference) |
| POST | `/auth/google` | Public; verified Google identity | [accounts-users-auth.md](platform/accounts-users-auth.md#3-api-reference) |
| POST | `/auth/logout` | Public | [accounts-users-auth.md](platform/accounts-users-auth.md#3-api-reference) |
| POST | `/auth/renew` | Authenticated | [accounts-users-auth.md](platform/accounts-users-auth.md#3-api-reference) |
| PUT | `/billing-review/:entryID/:accountID/:userID` | M | [billing-review.md](invoicing/billing-review.md#3-api-reference) |
| GET | `/billing-review/distinct-entities/:accountID/:userID` | M | [billing-review.md](invoicing/billing-review.md#3-api-reference) |
| GET | `/billing-review/earliest-unbilled-month/:accountID/:userID` | M | [billing-review.md](invoicing/billing-review.md#3-api-reference) |
| GET | `/billing-review/pending/:accountID/:userID` | M | [billing-review.md](invoicing/billing-review.md#3-api-reference) |
| GET | `/billing-review/pre-invoice/:accountID/:userID` | M | [billing-review.md](invoicing/billing-review.md#3-api-reference) |
| GET | `/billing-review/reprocess-count/:accountID/:userID` | M | [billing-review.md](invoicing/billing-review.md#3-api-reference) |
| POST | `/billing-review/reprocess-with-overrides/:entryID/:accountID/:userID` | M | [billing-review.md](invoicing/billing-review.md#3-api-reference) |
| POST | `/billing-review/reprocess/:accountID/:userID` | M | [billing-review.md](invoicing/billing-review.md#3-api-reference) |
| PUT | `/billing-review/transaction/:transactionID/:accountID/:userID` | M | [billing-review.md](invoicing/billing-review.md#3-api-reference) |
| GET | `/billing-review/weekly/:accountID/:userID` | M | [billing-review.md](invoicing/billing-review.md#3-api-reference) |
| GET | `/customer/lookup/:accountID/:userID` | M | [customers.md](work/customers.md#h9-customer-directory-and-search) |
| GET | `/customer/activeCustomers/:accountID/:userID` | M | [customers.md](work/customers.md#3-api-reference) |
| GET | `/customer/activeCustomers/customerByID/:accountID/:userID/:customerID` (`section=invoices`, `payments` or `retainers` for entry forms) | M | [customers.md](work/customers.md#3-api-reference) |
| POST | `/customer/createCustomer/:accountID/:userID` | M | [customers.md](work/customers.md#3-api-reference) |
| DELETE | `/customer/deleteCustomer/:customerID/:accountID/:userID` | M | [customers.md](work/customers.md#3-api-reference) |
| GET | `/customer/statement/:accountID/:userID/:customerID` | M | [customers.md](work/customers.md#3-api-reference) |
| PUT | `/customer/updateCustomer/:accountID/:userID` | M | [customers.md](work/customers.md#3-api-reference) |
| GET | `/healthz/` | Public | [operations.md](platform/operations.md#3-operational-api-reference) |
| GET | `/healthz/check` | Public | [operations.md](platform/operations.md#3-operational-api-reference) |
| GET | `/initialData/initialBlob/:accountID/:userID` | Authenticated | [initial-data-and-notifications.md](work/initial-data-and-notifications.md#3-api-reference) |
| POST | `/invoices/createInvoice/:accountID/:userID` | M | [month-end-finalize.md](invoicing/month-end-finalize.md#3-api-reference) |
| GET | `/invoices/createInvoice/AccountsWithBalance/:accountID/:invoiceID` | M | [create-invoice-engine.md](invoicing/create-invoice-engine.md#3-api-reference) |
| DELETE | `/invoices/deleteInvoice/:accountID/:invoiceID` | M | [invoices.md](invoicing/invoices.md#3-api-reference) |
| GET | `/invoices/downloadFile/:accountID/:userID` | M | [storage-and-downloads.md](platform/storage-and-downloads.md#3-api-reference) |
| GET | `/invoices/getInvoiceDetails/:invoiceID/:accountID/:userID` | M | [invoices.md](invoicing/invoices.md#3-api-reference) |
| GET | `/invoices/getInvoices/:accountID/:invoiceID` | M | [invoices.md](invoicing/invoices.md#3-api-reference) |
| GET | `/invoices/getInvoicesPaginated/:accountID/:userID` | M | [invoices.md](invoicing/invoices.md#3-api-reference) |
| GET | `/invoices/:invoiceID/history/:accountID/:userID` | M | [invoices.md](invoicing/invoices.md#3-api-reference) |
| POST | `/invoices/:invoiceID/exceptions/:accountID/:userID` | M | [invoices.md](invoicing/invoices.md#3-api-reference) |
| POST | `/invoices/:invoiceID/exceptions/:exceptionID/reverse/:accountID/:userID` | M | [invoices.md](invoicing/invoices.md#3-api-reference) |
| POST | `/invoices/:invoiceID/exceptions/:exceptionID/resolve/:accountID/:userID` | M | [invoices.md](invoicing/invoices.md#3-api-reference) |
| POST | `/jobCategories/createJobCategory/:accountID/:userID` | M | [job-categories-and-types.md](work/job-categories-and-types.md#3-api-reference) |
| DELETE | `/jobCategories/deleteJobCategory/:jobCategoryID/:accountID/:userID` | M | [job-categories-and-types.md](work/job-categories-and-types.md#3-api-reference) |
| GET | `/jobCategories/getSingleJobCategory/:jobCategoryID/:accountID/:userID` | M | [job-categories-and-types.md](work/job-categories-and-types.md#3-api-reference) |
| PUT | `/jobCategories/updateJobCategory/:accountID/:userID` | M | [job-categories-and-types.md](work/job-categories-and-types.md#3-api-reference) |
| POST | `/jobTypes/createJobType/:accountID/:userID` | M | [job-categories-and-types.md](work/job-categories-and-types.md#3-api-reference) |
| DELETE | `/jobTypes/deleteJobType/:jobTypeID/:accountID/:userID` | M | [job-categories-and-types.md](work/job-categories-and-types.md#3-api-reference) |
| GET | `/jobTypes/getSingleJobType/:jobTypeID/:accountID/:userID` | M | [job-categories-and-types.md](work/job-categories-and-types.md#3-api-reference) |
| PUT | `/jobTypes/updateJobType/:accountID/:userID` | M | [job-categories-and-types.md](work/job-categories-and-types.md#3-api-reference) |
| POST | `/jobs/createJob/:accountID/:userID` | M | [jobs.md](work/jobs.md#3-api-reference) |
| DELETE | `/jobs/deleteJob/:jobID/:accountID/:userID` | M | [jobs.md](work/jobs.md#3-api-reference) |
| GET | `/jobs/getJobs/:accountID/:userID` | M | [jobs.md](work/jobs.md#h9-bounded-job-reads) |
| GET | `/jobs/getActiveCustomerJobs/:accountID/:userID/:customerID` (bounded search; optional `currentCycle=true`) | M | [jobs.md](work/jobs.md#3-api-reference) |
| GET | `/jobs/getSingleJob/:customerJobID/:accountID/:userID` | M | [jobs.md](work/jobs.md#3-api-reference) |
| PUT | `/jobs/updateJob/:accountID/:userID` | M | [jobs.md](work/jobs.md#3-api-reference) |
| GET | `/notifications/:accountID/:userID` | Self / M | [initial-data-and-notifications.md](work/initial-data-and-notifications.md#3-api-reference) |
| PUT | `/notifications/:accountID/:userID/read-all` | Self / M | [initial-data-and-notifications.md](work/initial-data-and-notifications.md#3-api-reference) |
| GET | `/notifications/:accountID/:userID/unread-count` | Self / M | [initial-data-and-notifications.md](work/initial-data-and-notifications.md#3-api-reference) |
| PUT | `/notifications/:notificationID/:accountID/:userID/read` | Self / M | [initial-data-and-notifications.md](work/initial-data-and-notifications.md#3-api-reference) |
| POST | `/payments/createPayment/:accountID/:userID` | M | [payments.md](ledger/payments.md#3-api-reference) |
| DELETE | `/payments/deletePayment/:accountID/:userID` | M | [payments.md](ledger/payments.md#3-api-reference) |
| GET | `/payments/getPayments/:accountID/:userID` | M | [payments.md](ledger/payments.md#3-api-reference) |
| GET | `/payments/getSinglePayment/:paymentID/:accountID/:userID` | M | [payments.md](ledger/payments.md#3-api-reference) |
| POST | `/payments/reversePayment/:accountID/:userID` | M | [payments.md](ledger/payments.md#3-api-reference) |
| PUT | `/payments/updatePayment/:accountID/:userID` | M | [payments.md](ledger/payments.md#3-api-reference) |
| POST | `/pending-payments/approve/:accountID/:userID` | M | [pending-payments.md](ledger/pending-payments.md#3-api-reference) |
| PUT | `/pending-payments/approve/:paymentID/:accountID/:userID` | M | [pending-payments.md](ledger/pending-payments.md#3-api-reference) |
| GET | `/pending-payments/counts/:accountID/:userID` | M | [pending-payments.md](ledger/pending-payments.md#3-api-reference) |
| GET | `/pending-payments/file-preview/:accountID/:userID` | M | [pending-payments.md](ledger/pending-payments.md#3-api-reference) |
| DELETE | `/pending-payments/file/:accountID/:userID` | M | [pending-payments.md](ledger/pending-payments.md#3-api-reference) |
| GET | `/pending-payments/files/:accountID/:userID` | M | [pending-payments.md](ledger/pending-payments.md#3-api-reference) |
| GET | `/pending-payments/list/:accountID/:userID` | M | [pending-payments.md](ledger/pending-payments.md#3-api-reference) |
| GET | `/pending-payments/single/:paymentID/:accountID/:userID` | M | [pending-payments.md](ledger/pending-payments.md#3-api-reference) |
| PUT | `/pending-payments/soft-delete/:paymentID/:accountID/:userID` | M | [pending-payments.md](ledger/pending-payments.md#3-api-reference) |
| POST | `/pending-payments/upload/:accountID/:userID` | M + account 1 | [pending-payments.md](ledger/pending-payments.md#3-api-reference) |
| POST | `/quotes/createQuote` | M | [quotes.md](work/quotes.md#3-api-reference) |
| DELETE | `/quotes/deleteQuote/:accountID/:quoteID` | M | [quotes.md](work/quotes.md#3-api-reference) |
| GET | `/quotes/getActiveQuotes/:accountID/:quoteID` | M | [quotes.md](work/quotes.md#3-api-reference) |
| PUT | `/quotes/updateQuote` | M | [quotes.md](work/quotes.md#3-api-reference) |
| POST | `/recurringCustomer/createRecurringCustomer/:accountID/:userID` | M | [customers.md](work/customers.md#3-api-reference) |
| DELETE | `/recurringCustomer/deleteRecurringCustomer/:accountID/:recurringCustomerId` | M | [customers.md](work/customers.md#3-api-reference) |
| GET | `/recurringCustomer/getActiveRecurringCustomers/:accountID/:userID` | M | [customers.md](work/customers.md#3-api-reference) |
| PUT | `/recurringCustomer/updateRecurringCustomer` | M | [customers.md](work/customers.md#3-api-reference) |
| POST | `/retainers/createRetainer/:accountID/:userID` | M | [retainers-and-prepayments.md](ledger/retainers-and-prepayments.md#3-api-reference) |
| DELETE | `/retainers/deleteRetainer/:retainerID/:accountID/:userID` | M | [retainers-and-prepayments.md](ledger/retainers-and-prepayments.md#3-api-reference) |
| GET | `/retainers/getRetainers/:accountID/:userID` | M | [retainers](ledger/retainers-and-prepayments.md#h9-paged-retainer-register) |
| GET | `/retainers/getActiveRetainers/:customerID/:accountID/:userID` | M | [retainers-and-prepayments.md](ledger/retainers-and-prepayments.md#3-api-reference) |
| GET | `/retainers/getSingleRetainer/:retainerID/:accountID/:userID` | M | [retainers-and-prepayments.md](ledger/retainers-and-prepayments.md#3-api-reference) |
| PUT | `/retainers/updateRetainer/:accountID/:userID` | M | [retainers-and-prepayments.md](ledger/retainers-and-prepayments.md#3-api-reference) |
| GET | `/time-tracker-staff/:accountID/:userID` | M | [time-tracking.md](platform/time-tracking.md#3-api-reference) |
| POST | `/time-tracker-staff/:accountID/:userID` | M | [time-tracking.md](platform/time-tracking.md#3-api-reference) |
| DELETE | `/time-tracker-staff/:accountID/:userID/:staffID` | M | [time-tracking.md](platform/time-tracking.md#3-api-reference) |
| PUT | `/time-tracker-staff/:accountID/:userID/:staffID` | M | [time-tracking.md](platform/time-tracking.md#3-api-reference) |
| GET | `/time-tracking/download/by-name/:accountID/:userID` | Self / M | [time-tracking.md](platform/time-tracking.md#3-api-reference) |
| GET | `/time-tracking/history/:accountID/:userID` | Self / M | [time-tracking.md](platform/time-tracking.md#3-api-reference) |
| GET | `/time-tracking/history/download/:accountID/:userID` | Self / M | [time-tracking.md](platform/time-tracking.md#3-api-reference) |
| DELETE | `/time-tracking/template/delete/:accountID/:userID` | S + template owner account | [time-tracking.md](platform/time-tracking.md#3-api-reference) |
| GET | `/time-tracking/template/latest/:accountID/:userID` | Self / M | [time-tracking.md](platform/time-tracking.md#3-api-reference) |
| GET | `/time-tracking/template/list/:accountID/:userID` | A; owner versions only | [time-tracking.md](platform/time-tracking.md#3-api-reference) |
| POST | `/time-tracking/template/upload/:accountID/:userID` | S + template owner account | [time-tracking.md](platform/time-tracking.md#3-api-reference) |
| POST | `/time-tracking/upload/:accountID/:userID` | Self / M | [time-tracking.md](platform/time-tracking.md#3-api-reference) |
| GET | `/time-tracking/users/:accountID/:userID` | Self / M | [time-tracking.md](platform/time-tracking.md#3-api-reference) |
| POST | `/timesheets/ai/kickoff/:accountID/:userID` | Authenticated; own entries or M | [timesheets-and-ingestion.md](platform/timesheets-and-ingestion.md#3-api-reference) |
| GET | `/timesheets/countsByEmployee/:accountID/:userID` | M | [timesheets-and-ingestion.md](platform/timesheets-and-ingestion.md#3-api-reference) |
| DELETE | `/timesheets/deleteTimesheetEntry/:timesheetEntryID/:accountID/:userID` | M | [timesheets-and-ingestion.md](platform/timesheets-and-ingestion.md#3-api-reference) |
| GET | `/timesheets/fetchTimesheetsByMonth/:queryUserID/:accountID/:userID` | Self / M (queryUserID) | [timesheets-and-ingestion.md](platform/timesheets-and-ingestion.md#3-api-reference) |
| GET | `/timesheets/getAllTimesheetsForEmployeeByUserID/:queryUserID/:accountID/:userID` | Self / M (queryUserID) | [timesheets-and-ingestion.md](platform/timesheets-and-ingestion.md#3-api-reference) |
| GET | `/timesheets/getTimesheetEntries/:accountID/:userID` | M | [timesheets-and-ingestion.md](platform/timesheets-and-ingestion.md#3-api-reference) |
| GET | `/timesheets/getTimesheetEntriesByUserID/:queryUserID/:accountID/:userID` | Self / M (queryUserID) | [timesheets-and-ingestion.md](platform/timesheets-and-ingestion.md#3-api-reference) |
| POST | `/timesheets/moveToTransactions/:accountID/:userID` | M | [timesheets-and-ingestion.md](platform/timesheets-and-ingestion.md#3-api-reference) |
| POST | `/transactions/createTransaction/:accountID/:userID` | M | [transactions.md](work/transactions.md#3-api-reference) |
| DELETE | `/transactions/deleteTransaction/:accountID/:userID` | M | [transactions.md](work/transactions.md#3-api-reference) |
| GET | `/transactions/exportTransactions/:accountID/:userID` | M | [transactions.md](work/transactions.md#3-api-reference) |
| GET | `/transactions/fetchEmployeeTransactions/:startDate/:endDate/:accountID/:userID` | M | [transactions.md](work/transactions.md#3-api-reference) |
| GET | `/transactions/getSingleTransaction/:customerID/:transactionID/:accountID/:userID` | M | [transactions.md](work/transactions.md#3-api-reference) |
| GET | `/transactions/getTransactions/:accountID/:userID` | M | [transactions.md](work/transactions.md#3-api-reference) |
| PUT | `/transactions/updateTransaction/:accountID/:userID` | M | [transactions.md](work/transactions.md#3-api-reference) |
| POST | `/user/createUser/:accountID/:userID` | S | [accounts-users-auth.md](platform/accounts-users-auth.md#3-api-reference) |
| DELETE | `/user/deleteUser/:accountID/:userID` | S | [accounts-users-auth.md](platform/accounts-users-auth.md#3-api-reference) |
| GET | `/user/fetchSingleUser/:accountID/:userID` | Self / M | [accounts-users-auth.md](platform/accounts-users-auth.md#3-api-reference) |
| PUT | `/user/updateUser/:accountID/:userID` | S | [accounts-users-auth.md](platform/accounts-users-auth.md#3-api-reference) |
| POST | `/workDescriptions/createWorkDescription/:accountID/:userID` | M | [work-descriptions.md](work/work-descriptions.md#3-api-reference) |
| DELETE | `/workDescriptions/deleteWorkDescription/:workDescriptionID/:accountID/:userID` | M | [work-descriptions.md](work/work-descriptions.md#3-api-reference) |
| GET | `/workDescriptions/getSingleWorkDescription/:workDescriptionID/:accountID/:userID` | M | [work-descriptions.md](work/work-descriptions.md#3-api-reference) |
| PUT | `/workDescriptions/updateWorkDescription/:accountID/:userID` | M | [work-descriptions.md](work/work-descriptions.md#3-api-reference) |
| POST | `/writeOffs/createWriteOffs/:accountID/:userID` | M | [write-offs-and-adjustments.md](ledger/write-offs-and-adjustments.md#3-api-reference) |
| DELETE | `/writeOffs/deleteWriteOffs/:accountID/:userID` | M | [write-offs-and-adjustments.md](ledger/write-offs-and-adjustments.md#3-api-reference) |
| GET | `/writeOffs/getSingleWriteOff/:writeOffID/:accountID/:userID` | M | [write-offs-and-adjustments.md](ledger/write-offs-and-adjustments.md#3-api-reference) |
| GET | `/writeOffs/getWriteOffs/:accountID/:userID` | M | [write-offs-and-adjustments.md](ledger/write-offs-and-adjustments.md#3-api-reference) |
| PUT | `/writeOffs/updateWriteOffs/:accountID/:userID` | M | [write-offs-and-adjustments.md](ledger/write-offs-and-adjustments.md#3-api-reference) |

## Original consistency-pass summary

- **25 feature documents checked and updated**, including calculation/edit sections, endpoint ownership, cross-links, source anchors and coverage notes.
- **4 original findings files reviewed and retained unchanged**; **3 overview/index/review files added**. The catalog contains all **32 Markdown documents**.
- **147 endpoints indexed**, each with one feature owner: ledger 26, work 43, invoicing 39 and platform 39. All 135 matrix entries and all 28 router mounts are covered.
- Static checks found **no missing, extra or duplicate feature contracts**, no broken local document links/anchors, and no missing or out-of-range source citations.
- **39 distinct findings confirmed: 7 P1, 29 P2 and 3 P3**. Eight duplicate notes were merged; no original finding was dropped as false.
- Only documentation was written. No code edits, git commands, integration tests, database writes or cloud operations were performed.


### Owner run 2 endpoint index additions

| Method | Path | Role | Owning document |
|---|---|---|---|
| GET | `/retainers/:retainerID/events/:accountID/:userID` | M | [Retainer events](ledger/retainers-and-prepayments.md#manual-refunds-and-adjustments-run-2) |
| POST | `/retainers/:retainerID/events/:accountID/:userID` | M | [Retainer events](ledger/retainers-and-prepayments.md#manual-refunds-and-adjustments-run-2) |
| GET | `/duplicates/:accountID/:userID` | M | [Duplicates](ledger/duplicates.md) |
| POST | `/duplicates/:accountID/:userID` | M | [Duplicates](ledger/duplicates.md) |
| POST | `/duplicates/scan/:accountID/:userID` | M | [Duplicates](ledger/duplicates.md) |
| POST | `/duplicates/:duplicateID/resolve/:accountID/:userID` | M | [Duplicates](ledger/duplicates.md) |

Run 3 changes existing endpoint contracts without adding routes: Create Invoice eligibility/generation, signed Account Audit/AR, and shared time-pricing paths. See the [decision record](decisions/2026-09-24-owner-decisions.md) and [run 3 results](decisions/2026-09-25-run-3-results.md). Finalize means sent and locked; drafts remain editable and write nothing to the ledger.

### H1 business entity endpoint index additions

All account IDs and actors come from the verified session. `A` means Admin or Super Admin, `M` the existing financial-operator gate, and Authenticated includes read-only employees. Optional `entityId` now scopes existing financial lists/exports; new financial documents require an active choice.

| Method | Path | Role | Owning document |
|---|---|---|---|
| GET | `/billing-entities` | M | [Business entities](platform/billing-entities.md#api) |
| POST | `/billing-entities` | A | [Business entities](platform/billing-entities.md#api) |
| GET | `/billing-entities/balances` | M | [Business entities](platform/billing-entities.md#api) |
| GET | `/billing-entities/review` | A | [Business entities](platform/billing-entities.md#api) |
| POST | `/billing-entities/review/:entryID/resolve` | A | [Business entities](platform/billing-entities.md#api) |
| GET | `/billing-entities/transfers` | Manager or admin | [Business entities](platform/billing-entities.md#api) |
| POST | `/billing-entities/transfers` | A | [Business entities](platform/billing-entities.md#api) |
| GET | `/billing-entities/work/:transactionID` | A | [Business entities](platform/billing-entities.md#api) |
| POST | `/billing-entities/work/:transactionID` | A | [Business entities](platform/billing-entities.md#api) |
| GET | `/billing-entities/cutover` | A | [Business entities](platform/billing-entities.md#api) |
| POST | `/billing-entities/cutover` | A | [Business entities](platform/billing-entities.md#api) |
| GET | `/billing-entities/:entityID` | A | [Business entities](platform/billing-entities.md#api) |
| PATCH | `/billing-entities/:entityID` | A | [Business entities](platform/billing-entities.md#api) |
| POST | `/billing-entities/:entityID/aliases` | A | [Business entities](platform/billing-entities.md#api) |
| DELETE | `/billing-entities/:entityID/aliases/:aliasID` | A | [Business entities](platform/billing-entities.md#api) |
| GET | `/billing-entities/:entityID/logo` | A | [Business entities](platform/billing-entities.md#api) |
| POST | `/billing-entities/:entityID/logo` | A | [Business entities](platform/billing-entities.md#api) |

## H3 endpoint index additions

All session-account routes below use `src/endpoints/corrections/corrections-router.js`. Reads retain manager-level access; all POSTs require admin or super admin, without approval. Contract details and refusal behavior: [corrections](ledger/invoice-corrections.md).

| Method | Route | Role |
|---|---|---|
| GET | `/invoices/:invoiceID/corrections` | Manager/admin |
| POST | `/invoices/:invoiceID/credit-memos` | Admin |
| POST | `/invoices/:invoiceID/void-rebill/preview` | Admin |
| POST | `/invoices/:invoiceID/void-rebill` | Admin |
| GET | `/credits/:creditID/refundable` | Manager/admin |
| POST | `/credits/:creditID/refunds` | Admin |
| GET | `/credit-memos` | Manager/admin |
| GET | `/credit-memos/:recordID` | Manager/admin |
| GET | `/credit-memos/:recordID/pdf` | Manager/admin |
| POST | `/credit-memos/:memoID/reversals` | Admin |
| GET | `/credit-memos/reversals/:recordID/pdf` | Manager/admin |
| GET | `/refunds` | Manager/admin |
| GET | `/refunds/:recordID` | Manager/admin |
| GET | `/refunds/:recordID/pdf` | Manager/admin |
| GET | `/invoice-voids/:recordID/pdf` | Manager/admin |

Existing write-off create/update/delete, retainer-event POST and duplicate resolve `action=remove` are now admin-only. Bounced-check actions retain/enforce the same rule. Duplicate flag/dismiss and payment/invoice entry permissions are unchanged.

## H4 endpoint index additions

| Method | Path | Role | Owner |
|---|---|---|---|
| GET | `/recurringCustomer/plans` | Manager/admin | [recurring billing](work/recurring-billing.md#api-contracts) |
| POST | `/recurringCustomer/plans` | Manager/admin | [recurring billing](work/recurring-billing.md#api-contracts) |
| GET | `/recurringCustomer/plans/:planID` | Manager/admin | [recurring billing](work/recurring-billing.md#api-contracts) |
| PATCH | `/recurringCustomer/plans/:planID` | Manager/admin | [recurring billing](work/recurring-billing.md#api-contracts) |
| GET | `/recurringCustomer/due` | Manager/admin | [recurring billing](work/recurring-billing.md#api-contracts) |
| POST | `/recurringCustomer/prepare` | Manager/admin | [recurring billing](work/recurring-billing.md#api-contracts) |
| POST | `/recurringCustomer/:planID/catch-up` | Manager/admin | [recurring billing](work/recurring-billing.md#api-contracts) |
| PATCH | `/recurringCustomer/occurrences/:occurrenceID` | Manager/admin | [recurring billing](work/recurring-billing.md#api-contracts) |
| POST | `/recurringCustomer/occurrences/:occurrenceID/skip` | Manager/admin | [recurring billing](work/recurring-billing.md#api-contracts) |
