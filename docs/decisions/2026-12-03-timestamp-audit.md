# Issue 102 · Timestamps displayed seven hours late

**Recommendation.** Migrate event instants to `timestamptz` in stages. DS2 currently stores two different wall clocks in some of the same columns. A process-wide UTC parser for OID 1114 would correct the UTC-written rows and introduce a seven-hour error on Phoenix-written rows.

## Reproduction and interpretation

The backend sets `TZ=America/Phoenix` in `Dockerfile:5`. With the installed pg driver in that zone, decoding the plain timestamp `2026-12-03 12:00:00` yields `2026-12-03T19:00:00.000Z`. If a UTC database session wrote noon for an event at noon UTC, the API has moved the instant forward seven hours. Conversely, binding a JavaScript Date for that same instant through pg produces `2026-12-03T05:00:00.000-07:00`. PostgreSQL discards the offset on input to a plain timestamp, leaving 05:00. Reading *that* value as UTC would move the instant back seven hours. Both driver operations can be reproduced without a database connection.

The inventory covers the schema snapshot through migration 018 and migrations 019–063, the backend's persisted writes, and the maintenance writers identified below. The reported database session zone is UTC. The pool in `src/utils/db.js:32` leaves the session zone to PostgreSQL. Source inspection cannot establish the session zone or the writer of any individual historical row.

## Writes by table

In the tables below, **default** means the insert omits the column and PostgreSQL evaluates `now()` in the writer's session zone. **DB clock** means an explicit `clock_timestamp()` (also used by `ledgerNow` in `src/endpoints/payments/ledger-helpers.js:37`). It records the time after a ledger lock is acquired. Replacing it with transaction-start `now()` could reorder snapshots. References without a directory prefix are relative to `src/endpoints/`. Each shared write is cited at the service or mapper used by its callers.

### Accounts, customers and work catalog

| Table | Plain timestamp writes |
| --- | --- |
| `accounts` | `created_at` has a default. Account creation supplies a JS string from `dayjs(newAccount.created_at).format()`, using the process clock when omitted and formatting in local time. Mapper `account/accountObjects.js:23`, insert `account/account-service.js:50`. |
| `account_information` | `created_at` default on address creation, `account/account-service.js:72`. |
| `account_automation_settings` | `created_at` and `updated_at` default on seed and insert, `account/automation-settings-service.js:15` and `:114`. On conflict the settings update explicitly writes DB `now()` to `updated_at` at `:122`. |
| `account_automation_recipients` | `created_at` and `updated_at` default when inserting replacement recipients, `account/automation-settings-service.js:93`. |
| `customers` | `created_at` default on create, `customer/customer-service.js:127`. |
| `customer_information` | `created_at` default on address create, `customer/customer-service.js:134`. |
| `users` | `created_at` default on create, `user/user-service.js:8` and `scripts/seed_google_auth_admin.sql:9`. Update can pass the caller's `createdAt` through, `user/userObjects.js:60` and `user/user-service.js:15`. Its zone depends on the supplied representation. |
| `user_login_log` | `created_at` default on login, `auth/auth-router.js:49` and `auth/auth-service.js:53`. |
| `time_tracker_staff` | `created_at` default on staff-list insertion. Conflict update changes only the active flag, `timeTrackerStaff/timeTrackerStaff-service.js:52`. |
| `customer_general_work_descriptions` | `created_at` default on create, `workDescriptions/workDescriptions-service.js:11`. Update can copy the client's `createdAt`, `workDescriptions/workDescriptionsObjects.js:22` and `workDescriptions/workDescriptions-service.js:16`. |
| `customer_job_categories` | `created_at` default, `jobCategories/jobCategories-service.js:12`. |
| `customer_job_types` | `created_at` default, `jobType/jobType-service.js:4`. |
| `customer_jobs` | Root jobs use the default, `job/job-service.js:75`, including tracker-selected job creation at `job/tracker-jobs.js:107`. Job total snapshots explicitly use the DB clock, `transactions/sharedTransactionFunctions.js:583`. |
| `customer_quotes` | `created_at` default, `quotes/quotes-service.js:16`. |
| `customer_rate_agreements` | `created_at` default on insert. The conflict update leaves it alone, `analytics/analytics-service.js:72`. |

### Ledger and statement evidence

| Table | Plain timestamp writes |
| --- | --- |
| `customer_transactions` | Ordinary work sets `created_at` with JS `new Date()` in `transactions/transactionsObjects.js:57`, passed through `transactions/sharedTransactionFunctions.js:740` and `:786`. Entry points include manual create at `transactions/transactions-router.js:91`, tracker apply at `timesheets/timesheets-router.js:392`, reviewer posting at `billingReview/billingReview-service.js:349` and auto-ingest at `timesheets/auto-ingest-orchestrator.js:647`. Recurring charges omit it and use the default at `recurringCustomer/recurring-billing.js:146`. |
| `customer_invoices` | New statement parents use the default at `invoice/invoiceDataInsertions/dataInsertionOrchestrator.js:123`. Payment logic removes the prior row's time when building a snapshot at `payments/payment-logic.js:318`. Explicit DB-clock writers are payment and reversal at `payments/payment-logic.js:530` and `:1090`, receipt posting at `payments/receipt-ledger.js:68`, write-off at `writeOffs/writeOffs-logic.js:126`, cascade edit at `billingReview/cascadeEdit.js:412`, absorption at `invoice/invoice-service.js:661`, correction and rebill at `corrections/corrections-service.js:63` and `corrections/void-rebill.js:159`, and payment reconciliation at `scripts/repair-mistagged-payments.js:180`. All write `created_at`. |
| `customer_payments` | `created_at` uses the DB clock for payments/reversals at `payments/payment-logic.js:543` and `:1091`, receipt posting at `payments/receipt-ledger.js:69`, and work-generated retainer payments at `transactions/sharedTransactionFunctions.js:788` and `:926`. Issued-parent credit linkage deliberately copies the invoice's exact stored timestamp in SQL at `payments/receipt-ledger.js:86`. |
| `customer_payments_processed` | `created_at` defaults on omission in `migrations/schema-snapshot-2026-09-22.sql:638`. The inserting Lambda is external to this backend, as documented at `pendingPayments/pendingPayments-service.js:21`. Its actual insert values require separate evidence. Approval sets `date_processed` with DB `now()` at `pendingPayments/pendingPayments-service.js:124`. |
| `customer_retainers_and_prepayments` | `created_at` DB clock for manual creation at `retainer/retainer-logic.js:73`, overpayment and draw at `payments/payment-logic.js:394` and `:519`, cancellations at `:744` and `:783`, transaction-linked draw/restore at `transactions/sharedTransactionFunctions.js:165` and `:219`, event snapshots at `retainer/retainer-events.js:51` and transfer sides at `billingEntities/transfers.js:27` and `:28`. |
| `customer_writeoffs` | `created_at` explicit DB clock on ledger write, `writeOffs/writeOffs-logic.js:135`. |
| `invoice_lock_policy` | `legacy_before` DB-clock default on first installation, `migrations/023.sent_invoice_locks.sql:4` and `:6`. |
| `invoice_issues` | `issued_at` DB-clock default for a new issue, `migrations/023.sent_invoice_locks.sql:12` and `invoice/sentInvoiceLocks.js:34`. Legacy capture copies the original invoice's stored `created_at` in SQL at `invoice/sentInvoiceLocks.js:31`. |
| `invoice_exceptions` | `created_at` DB-clock default at `migrations/023.sent_invoice_locks.sql:36`, insert at `invoice/invoiceExceptions.js:93`. |
| `invoice_revisions` | `created_at` DB-clock default at `migrations/023.sent_invoice_locks.sql:60`, initial and revised artifacts at `invoice/sentInvoiceLocks.js:74` and `invoice/invoiceExceptions.js:174`. |
| `invoice_history` | `created_at` DB-clock default at `migrations/023.sent_invoice_locks.sql:71`, insert at `invoice/sentInvoiceLocks.js:21`. |
| `retainer_events` | `created_at` DB-clock default at `migrations/024.retainer_events_duplicates.sql:19`. The event writer supplies the DB clock explicitly at `retainer/retainer-events.js:52`. |
| `duplicate_flags` | `created_at` DB-clock default on insert at `duplicates/duplicates-service.js:52`. Reopening sets it to the DB clock and clears `resolved_at` at `:62`. Resolution and closure set `resolved_at` to the DB clock at `:185` and `:193`. |
| `duplicate_history` | `created_at` DB-clock default at `migrations/024.retainer_events_duplicates.sql:57`, insert at `duplicates/duplicates-service.js:47`. |

Three exported legacy row mappers rebuild an existing `created_at` with `new Date(row.created_at)` at `transactions/transactionsObjects.js:113`, `payments/paymentsObjects.js:52` and `writeOffs/writeOffsObjects.js:51`. Their corresponding bulk upsert methods at `transactions/transactions-service.js:241`, `payments/payments-service.js:104` and `writeOffs/writeOffs-service.js:93` can write supplied timestamps. There are no current backend call sites for those upserts. Finalization updates linkage columns in place, as described at `invoice/invoiceDataInsertions/dataInsertionOrchestrator.js:27`.

### Tracker, AI and audit

| Table | Plain timestamp writes |
| --- | --- |
| `timesheet_entries` | Tracker upload defaults `created_at` at `timesheets/timesheets-service.js:274`. Auto-ingest sets `ai_attempted_at` with JS Dates at `timesheets/auto-ingest-orchestrator.js:486` and `:631`. Reprocessing clears it at `billingReview/billingReview-service.js:598`. |
| `ai_time_tracker_transaction_suggestions` | Auto-ingest defaults `created_at` on insert and supplies JS Dates for `updated_at` on insert and conflict at `timesheets/auto-ingest-orchestrator.js:444`, `:460` and `:465`. Reviewer apply and return-to-review set JS `updated_at` at `billingReview/billingReview-service.js:379` and `transactions/sharedTransactionFunctions.js:959`. The separate suggestions service binds SQL `NOW()` for batch updates and inserts (both columns) and patch updates at `timesheets/timesheet-suggestions-service.js:66`, `:89`, `:101` and `:152`. |
| `ai_category_training_examples` | Single and bulk insert take `uploaded_at` from the example or null and stamp `created_at` and `updated_at` with JS Dates, `aiIntegration/ai-category-training-service.js:18`, `:27` and `:34`. Mark-uploaded accepts a caller time or a new JS Date for `uploaded_at` and sets `updated_at` with DB `NOW()` at `:37` and `:42`. |
| `ai_reviewer_corrections` | `created_at` default at `aiIntegration/ai-reviewer-corrections-service.js:43`. |
| `ai_call_log` | `created_at` default. The JS ISO timestamp at `src/ai_integrations/bedrock/index.js:265` goes into the logging record. The SQL projection at `src/ai_integrations/bedrock/audit.js:33` omits it. |
| `notifications` | Single insert defaults `created_at`. `expires_at` is caller-supplied, null, or derived from a JS Date at `notifications/notifications-service.js:17` and `:25`. Bulk insert uses one JS Date for `created_at` and as the expiry base at `:33`, `:42` and `:43`. Individual/all read actions write JS Dates to `read_at` at `:105` and `:114`. Resolved-hold reconciliation writes SQL `CURRENT_TIMESTAMP` at `:54`. |
| `template_downloads` | `downloaded_at` default on download tracking, `timeTracking/template-builder.js:1242`. |
| `invalid_timesheets` | `created_at` default at `migrations/schema-snapshot-2026-09-22.sql:871`. No current backend writer found. |
| `timesheet_errors` | `created_at` default at `migrations/schema-snapshot-2026-09-22.sql:1067`. The removed error-writing flow is recorded in `timesheets/timesheetFunctions.js:13`. |
| `account_audits` | `created_at` default for completed and failed audit rows at `accountAudit/account-audit-service.js:275`. PDF attachment sets `pdf_generated_at` with DB `now()` at `accountAudit/account-audit-router.js:258`. |
| `client_integrity_installation` | `installed_at` seeded with the minimum stored activation for that code or DB `now()::timestamp` at `migrations/054.client_integrity_flags.sql:94`. |
| `client_integrity_activation` | `activated_at` has a DB-clock default at `migrations/054.client_integrity_flags.sql:71`. The seed explicitly copies the stored installation boundary at `:104`. |

## Data impact and rollout

1. Establish writer provenance before converting history. Compare raw microsecond timestamp text with independent, zone-aware evidence such as the corresponding audit event or a recorded upload instant. Group by service version, deployment zone and write path. In particular, separate recurring transactions from ordinary work, single notifications from bulk sends, and DB-updated suggestions from JS-updated ones. A single column can contain both wall clocks. Preserve the original value and flag rows with ambiguous provenance.
2. For verified UTC rows, interpreting the stored value with `AT TIME ZONE 'UTC'` recovers the instant. For verified Phoenix rows, use `AT TIME ZONE 'America/Phoenix'`. Convert copied issue/payment timestamps consistently with their sources. New writes should preserve instants end to end and keep the DB clock for lock-ordered snapshots. Business dates such as `invoice_date` and `transaction_date` are separate calendar values.
3. A UTC text parser for OID 1114 is a possible interim read fix **only after all values it will decode use UTC**. It changes every scalar 1114 result on that driver, including historical API output, without rewriting any stored value. It cannot repair mixed-origin SQL ordering, range filters, or previously serialized invoice evidence. A future parser needs explicit handling for nulls, fractional seconds and PostgreSQL infinity values.
4. For a staged `timestamptz` migration, preserve database precision and validate conversion against exact-text comparisons at `accountAudit/account-audit-service.js:11`, recorded-through cutoffs at `payments/legacy-obligations.js:91`, and lock boundaries at `invoice/sentInvoiceLocks.js:49`. Rehearse dependent views, indexes, triggers, notification expiry, day-boundary grouping and the API's date serialization. Compare ledger ordering and invoice membership before cutover. JS Date has millisecond precision, so a JS read/write round trip is unsuitable for converting ledger history.
