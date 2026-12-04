# Ledger conventions

## Owner decision update — 2026-09-25

Sent means the month-end finalize commit. Issued parents and their recorded ledger basis are immutable; the newest child holds the current balance. New receipts/credits skip the locked parent mirror. Absorption appends a zero child with the existing marker. Corrections require a selected-payment exception and append a positive reversal. Original PDFs and evidence remain unchanged. See [invoice locks and exceptions](../invoicing/invoices.md).


Reviewed from local source on 2026-09-24. Paths are relative to `DS2_Backend`; `../DS2_Frontend` and `../DS2_Lambdas` identify the sibling repositories. This is a description of the code, not a claim about deployed behavior. The original review inspected tests; executed remediation results are in the [F8–F22 log](../_review/fixes-F8-F22.md). The schema reference is the snapshot, not the historical `tables.sql`; later migrations must also be considered. (`migrations/README.md:5`.)

## 1. Purpose and UI

DS2 carries a customer's billed debt forward into a new statement. Payments, write-offs, and adjustments change that debt through invoice snapshots. Retainers hold money separately until a draw applies it. The ledger documents are [payments](payments.md), [retainers and prepayments](retainers-and-prepayments.md), [write-offs and adjustments](write-offs-and-adjustments.md), and [pending payments](pending-payments.md). (`src/endpoints/payments/payment-logic.js:471`, `src/endpoints/invoice/invoiceDataInsertions/dataInsertionOrchestrator.js:248`.)

| UI location | Route and source |
| --- | --- |
| Payments, retainers, write-offs, pending payments | `/transactions/customerPayments`, `/transactions/customerRetainers`, `/transactions/customerWriteOffs`, `/transactions/pendingPayments`; `../DS2_Frontend/src/Routes/GroupedRoutes/TransactionRoutes/TransactionsRoutes.js:27`. Components are under `src/Pages/Transactions/TransactionGrids/`, `TransactionForms/`, and `PendingPayments/` in the frontend. |
| Customer ledger tabs | `/customers/customersList/customerProfile/:customerId/customerPayments` and `/retainersAndPrePayments` beneath that profile; `../DS2_Frontend/src/Routes/GroupedRoutes/CustomerRoutes/CustomerRoutes.js:28`, `../DS2_Frontend/src/Routes/GroupedRoutes/CustomerRoutes/CustomerProfileSubRoutes.js:95`. |
| Invoice ledger tabs | `/invoices/invoices/invoiceDetail/invoicePayments`, `/invoiceWriteOffs`, `/invoiceRetainers`; `../DS2_Frontend/src/Routes/GroupedRoutes/InvoiceRoutes/InvoiceSubRoutes.js:55`. Components: `../DS2_Frontend/src/Pages/Invoices/InvoiceDetails/InvoicePayments.js:1`, `../DS2_Frontend/src/Pages/Invoices/InvoiceDetails/InvoiceWriteOffs.js:1`, `../DS2_Frontend/src/Pages/Invoices/InvoiceDetails/InvoiceRetainers.js:1`. |

## 2. Access rules

All four ledger routers require authentication and `requireManagerOrAdmin`. Its exact allowed roles are `manager`, `admin`, `super admin`, and `owner`, compared in lowercase. A valid token must identify an active user. The cookie is checked first, then a Bearer token. Missing, invalid, expired, or no-longer-valid-user authentication returns HTTP 401; an authenticated user outside the allowed roles gets HTTP 403. (`src/app.js:143`, `src/app.js:145`, `src/app.js:155`, `src/endpoints/auth/jwt-auth.js:7`, `src/endpoints/auth/jwt-auth.js:18`, `src/endpoints/auth/jwt-auth.js:64`, `src/endpoints/auth/jwt-auth.js:94`, `src/endpoints/auth/auth-service.js:26`.)

Every `:accountID` passes through `enforceAccountId`. It must convert to an integer equal to the authenticated user's account. A missing authenticated account returns 401; a malformed or different account returns 403. There is no super-admin account bypass here. The URL `:userID` is a legacy parameter: these routers have no self-or-privileged check on it. Create operations use the authenticated user's ID; body `accountID`, body `loggedByUserID`, and URL `userID` cannot choose the ledger owner or creator. (`src/endpoints/auth/account-scope.js:7`, `src/endpoints/payments/payments-router.js:6`, `src/endpoints/retainer/retainer-router.js:6`, `src/endpoints/writeOffs/writeOffs-router.js:6`, `src/endpoints/pendingPayments/pendingPayments-router.js:16`, `src/endpoints/payments/payment-logic.js:373`.)

The frontend manager gate allows `admin`, `manager`, `super admin` and `owner`, matching backend ledger access. This fixes finding [F37](../_review/findings.md#f37). (`../DS2_Frontend/src/Routes/ManagerAndAdminProtectedAccess.js:9`.)

## 3. API conventions

This file defines shared behavior and owns no endpoint. The four ledger feature guides own 26 contracts: 6 payments, 5 retainers, 5 write-offs and 10 pending payments. The adjustment endpoint belongs to [billing review](../invoicing/billing-review.md). See the complete [endpoint index](../README.md#endpoint-index).

| Shared contract | Exact behavior |
| --- | --- |
| HTTP versus JSON status | Payments, retainers, and write-offs generally send HTTP 200 even when JSON contains `status:404` or `status:500`. Their paginated lists use real HTTP error codes. Pending-payment routes use real HTTP status codes. Do not infer success from HTTP 200 alone. (`src/endpoints/payments/payments-router.js:26`, `src/endpoints/payments/payments-router.js:178`, `src/endpoints/retainer/retainer-router.js:94`, `src/endpoints/writeOffs/writeOffs-router.js:167`, `src/endpoints/pendingPayments/pendingPayments-router.js:27`.) |
| Common middleware errors | HTTP 401/403 as above; HTTP 429 at the application limiter, 300 requests per minute per IP, unless disabled or in tests. JSON bodies have a 1 MB application limit. Parser failures can return 400 for malformed JSON or 413 for oversize bodies before the router. The final error handler uses `err.status` or 500 and masks the message in production. (`src/app.js:70`, `src/app.js:94`, `src/app.js:120`, `src/app.js:178`.) |
| Pagination | Ledger list routes supply page 1 and limit 20. The shared helper itself defaults to limit 10, as used by timesheets; defaults are route-specific. `parseInt` is used, so `2.9` and `2x` become 2. Nonfinite or values below 1 fail; limit is capped at 500. Offset is `(page - 1) * limit`. Metadata is `{page,limit,totalItems,totalPages}`, with `totalPages = ceil(totalItems / limit)`. Ledger routes replace empty query values with their defaults; callers that pass query values directly can reject empty strings. (`src/utils/pagination.js:4`, `src/endpoints/payments/payments-router.js:152`.) |
| Grid | `{columns,rows}` generated from returned fields; row `id` is its array index. Empty input produces empty columns and rows. A tree groups by record ID and parent ID; an orphan is promoted to a root. These are display structures, not extra ledger records. (`src/utils/gridFunctions.js:6`, `src/utils/gridFunctions.js:68`.) |
| Sanitization and strings | `sanitizeFields` applies XSS filtering recursively to strings; it is not a field schema. Nullable strings map null, undefined, empty string, and literal `"null"`/`"undefined"` to null; other values become strings without trimming. Optional update fields can remain undefined. (`src/utils/sanitizeFields.js:8`, `src/endpoints/payments/ledger-helpers.js:424`.) |
| Booleans and IDs | Billable parsing accepts booleans, numeric truthiness, `true/t/1/yes/y`, and `false/f/0/no/n`, with a default for other input. `positiveIntOrNull` uses `Number` and requires an integer greater than zero. The overpayment/hold flags separately accept only boolean `true` or string `"true"`. (`src/endpoints/payments/ledger-helpers.js:429`, `src/endpoints/payments/ledger-helpers.js:446`, `src/endpoints/payments/payment-logic.js:345`.) |
| Numeric serialization | List/detail services return database columns directly. They do not promise to convert every PostgreSQL numeric/date value to a JavaScript number/date string format. Calculations explicitly use `Number` where needed. (`src/endpoints/payments/payments-service.js:1`, `src/endpoints/retainer/retainer-service.js:24`, `src/endpoints/payments/payment-logic.js:260`.) |

Business field limits appear in each document. Length and numeric precision limits that exist only in PostgreSQL are not friendly request validation: violating them reaches a router's database-error response. (`migrations/schema-snapshot-2026-09-22.sql:581`, `migrations/schema-snapshot-2026-09-22.sql:722`, `migrations/schema-snapshot-2026-09-22.sql:799`.)

## 4. Data model and stored markers

| Table | Ledger meaning and important columns |
| --- | --- |
| `customer_invoices` | Parent statement plus child balance snapshots. `customer_invoice_id`, `parent_invoice_id`, `account_id`, `customer_id`, `customer_info_id`, `invoice_number`, dates, beginning balance, signed payment/write-off totals, charges, retainers, total due, remaining balance, paid flags/date, creator, timestamp, file location, notes. Money is `numeric(10,2)`; invoice number is varchar(100), file location varchar(255). (`migrations/schema-snapshot-2026-09-22.sql:441`.) |
| `customer_payments` | Ordinary receipt/draw is negative; reversal is positive. Links to customer, job, selected retainer, and invoice snapshot; date, amount, method, reference, billable flag, creator, timestamp, note. (`migrations/schema-snapshot-2026-09-22.sql:581`, `src/endpoints/payments/payment-logic.js:435`, `src/endpoints/payments/payment-logic.js:1053`.) |
| `customer_retainers_and_prepayments` | Root receipt plus draw snapshots. Starting/current balances are negative available credit; drawing increases current balance toward zero. Root is normally `parent_retainer_id = null`; children point to the root. (`migrations/schema-snapshot-2026-09-22.sql:722`, `src/endpoints/retainer/retainerObjects.js:9`, `src/endpoints/payments/payment-logic.js:520`.) |
| `customer_writeoffs` | Negative credit; may link to an invoice snapshot, a job, both, or neither. Date, reason, amount, transaction type, creator and note. (`migrations/schema-snapshot-2026-09-22.sql:799`, `src/endpoints/writeOffs/writeOffsObjects.js:12`.) |
| `customer_transactions` | Work/charge amounts, quantity and unit cost; customer/job, retainer draw, and invoice links; billable/excess flags. Unbilled work has null invoice ID. (`migrations/schema-snapshot-2026-09-22.sql:758`, `src/endpoints/invoice/invoice-service.js:263`.) |
| `customer_payments_processed` | Extraction/review queue, not posted cash. It has its own `payment_id`, extracted/matched customers, review state, source filename and notes. Its ID is not a `customer_payments.payment_id`. (`migrations/schema-snapshot-2026-09-22.sql:617`, `src/endpoints/pendingPayments/pendingPayments-router.js:138`.) |

The schema has account FKs with account-delete cascades and creator FKs; many ledger customer/job/invoice/retainer links are plain integer columns, so application ownership checks matter. This is not a promise that a database FK checks each cross-account ledger relationship. Pending customer/matched-customer FKs use `ON DELETE SET NULL`. (`migrations/schema-snapshot-2026-09-22.sql:1878`, `migrations/schema-snapshot-2026-09-22.sql:1966`, `migrations/schema-snapshot-2026-09-22.sql:1990`, `migrations/schema-snapshot-2026-09-22.sql:1998`, `migrations/schema-snapshot-2026-09-22.sql:2054`, `migrations/schema-snapshot-2026-09-22.sql:2110`.)

| Marker | Meaning and consumer |
| --- | --- |
| `[absorbed_by:INV@YYYY-MM-DD]` in invoice `notes` | This chain has rolled into another statement. Do not apply new cash/credits to it. Absorption zeroes remaining balances, but does not rewrite the old paid flags. (`src/endpoints/invoice/invoice-service.js:509`, `src/endpoints/payments/payment-logic.js:99`.) |
| `[applied to INV; customer referenced OLD]` on payments; `[applied to INV; referenced OLD]` on write-offs | Entry redirected to a live current chain. (`src/endpoints/payments/payment-logic.js:490`, `src/endpoints/writeOffs/writeOffs-logic.js:110`.) |
| `[retainer_draw:N]` | Exact child retainer row created for a payment. (`src/endpoints/payments/payment-logic.js:534`, `src/endpoints/payments/ledger-helpers.js:309`.) |
| `[overpayment split: $X to INV, $Y to prepayment]`, `[prepayment_retainer:N]` | Applied amount plus separately banked excess and its exact root ID. The root has `[overpayment excess from payment on INV]`. (`src/endpoints/payments/payment-logic.js:500`, `src/endpoints/payments/payment-logic.js:545`.) |
| `[prepayment — no open invoice at entry]` | Funds banked without an invoice selection. The code does not verify that no open invoice exists. (`src/endpoints/payments/payment-logic.js:445`.) |
| `[reversal of payment #N] reason`, `[reversed YYYY-MM-DD: reason]` | Positive reversal links to original; original records reversal status. (`src/endpoints/payments/payment-logic.js:1053`, `src/endpoints/payments/payment-logic.js:1074`.) |
| `[cancelled by reversal of payment #N]` | Overpayment root cancelled by an NSF reversal, current amount zero, original starting amount retained. (`src/endpoints/payments/payment-logic.js:731`.) |
| `[pending_payment:N]`, `[posted_payment:N]`, `[posted_prepayment_retainer:N]` | Queue-to-ledger and ledger-to-queue note links. The last marker is used for a hold-only approval. (`src/endpoints/pendingPayments/pendingPayments-router.js:183`.) |
| `[adjustment: transaction #N Δ…]` | Billed-transaction correction recorded as another invoice snapshot. (`src/endpoints/billingReview/cascadeEdit.js:386`.) |

Client-supplied system links/status markers, including `[reversal of payment #N]`, are stripped before new payments and retainers. Stripping repeats until nested links stop producing another recognized marker. Their note edits, and write-off note edits, preserve stored system markers. Write-off creation itself does not call the link-stripping helper. The complete recognized set and regular expressions, including malformed reversal-status handling, are in the helpers. (`src/endpoints/payments/ledger-helpers.js:231`, `src/endpoints/payments/ledger-helpers.js:283`, `src/endpoints/writeOffs/writeOffs-logic.js:77`, `src/endpoints/writeOffs/writeOffs-logic.js:188`.)

## 5. Read logic

### Current debt and statement membership

The normal balance-forward model is **the newest parent statement represents the customer's billed debt**. Do not sum the remaining balances of every historical parent. For mutations, load account/customer roots with null parent, order by invoice date descending then ID descending, keep every root on the newest invoice date, and resolve each root's latest child by `created_at DESC, customer_invoice_id DESC`. Use that child balance, or the parent if no child. Exclude chains whose parent or latest child contains an absorption marker. If all roots on the newest date are absorbed, refuse rather than reopen an older balance. Same-day independent roots are deliberately supported. (`src/endpoints/payments/payment-logic.js:51`, `src/endpoints/payments/payment-logic.js:99`.)

Keep the requested chain if it is live. Otherwise choose the live chain with the largest remaining balance; payment/write-off creation refuses if that remapped target is not positive. The newest-parent lookup used for statement immutability also accepts a legacy self-parent and sorts by invoice date, timestamp, then ID descending. This is a separate query from current-chain selection. (`src/endpoints/payments/payment-logic.js:66`, `src/endpoints/payments/payment-logic.js:179`.)

Billing gets the latest parent marker per customer with `DISTINCT ON`, ordered by invoice date, timestamp, and ID. Payments and write-offs enter the period when their **own** `created_at` is strictly greater than the marker parent's timestamp, compared by PostgreSQL. Payment date and write-off date do not decide this membership. Exception: an auto `Retainer` payment (`[retainer_draw:D]`) of a still-unbilled retainer-funded entry follows that entry's work-period date gate. It bills on the same statement as the entry, even if created before the newest statement ([engine](../invoicing/create-invoice-engine.md)). The legacy fallback uses a supplied timestamp, or a date with `>=`; no marker means no cutoff. (`src/endpoints/invoice/invoice-service.js:10`, `src/endpoints/invoice/invoice-service.js:183`, `src/endpoints/invoice/invoice-service.js:288`, `src/endpoints/invoice/invoice-service.js:315`.)

Unbilled transactions (`customer_invoice_id IS NULL`) are fetched through the Phoenix billing date, with no lower date cutoff, joining jobs and job types. Future-dated work stays unbilled until its service date (verified by Pass2 calendar scenarios). Payments join invoice number; write-offs join linked invoice/root and job information. Retainers are fetched without a billing-date cutoff, ordered by database creation timestamp then ID, and also select an exact timestamp text value for in-memory comparison. These arrays are grouped by customer in memory. (`src/endpoints/invoice/invoice-service.js:263`, `src/endpoints/invoice/invoice-service.js:288`, `src/endpoints/invoice/invoice-service.js:315`, `src/endpoints/invoice/invoice-service.js:349`.)

Outstanding-invoice preparation selects roots by account, selected customer IDs and null parent, ordered by creation timestamp/ID descending. It separately fetches children whose parent ID is in that root set, with the same descending order; that child query does not repeat the account filter. It groups children by root in memory. (`src/endpoints/invoice/invoice-service.js:377`.)

For each root: skip an invoice date earlier than the customer's last bill date; include a nonzero signed parent without children; otherwise skip the whole group if its latest child is both zero and paid. If any child is nonzero, include children followed by parent. Otherwise include that same sequence if the parent creation timestamp is at/after the last bill date, or a zero child was created after that date. Those last checks compare timestamps to the bill date, not the exact statement marker used for period payments. (`src/endpoints/invoice/invoice-service.js:417`.)

The outstanding calculator groups this sequence by invoice number and uses only the latest snapshot arriving first. It excludes zero/absorbed rows and requires invoice date at/before the last bill date. Signed nonzero balances carry forward. Historical paid/zero snapshots never discard a later reopened/negative snapshot. Do not sum historical snapshots. (`src/endpoints/invoice/createInvoice/invoiceCalculations/outstandingInvoicesCalculations.js`.)

### Other views

The account invoice list inner-joins customers and creators, scopes on invoice account, and orders by invoice date descending. Lists and grids may contain parent and child history together. (`src/endpoints/invoice/invoice-service.js:31`.)

Accounts receivable selects newest-date roots, resolves each latest child with a lateral query ordered by timestamp/ID, groups by customer and statement date, and sums signed remaining; only nonzero customer sums remain. Its aging uses `EXTRACT(DAY FROM (NOW()-statement_date))::int`: 0–30, 31–60, 61–90, and over 90 days. Future dates also satisfy the first `<=30` bucket. Each customer's whole billed balance goes into the bucket for that statement date. (`src/endpoints/accountsReceivable/accounts-receivable-service.js:80`.)

The optional oldest-charge estimate selects positive billed billable transactions, orders by transaction date/ID descending, and forms a running sum including each charge and all newer charges. A charge remains partly unpaid under this estimate when `runningSum-chargeAmount < customerOutstanding`. Take the minimum date among those charges. This is a FIFO estimate, not stored allocation of each receipt. (`src/endpoints/accountsReceivable/accounts-receivable-service.js:167`.)

## 6. Calculations

1. After input validation, ledger calculations, invoice components and Account Audit use `round2` to round to the nearest cent, with half cents rounded away from zero. The helper shifts the decimal point of the absolute amount two places, rounds to whole cents, then restores the sign and divides by 100. For example, 10.075 rounds to 10.08 and -10.075 rounds to -10.08. Billing-review adjustments have a separate symmetric rounding helper. (`src/endpoints/payments/ledger-helpers.js:12`, `src/endpoints/billingReview/cascadeEdit.js:83`.)
2. A normal payment or write-off stores the negative of the validated positive amount. A snapshot's new remaining balance is old remaining plus that signed amount. A positive reversal adds debt. An unissued parent mirrors remaining balance, signed payment/write-off totals, and paid flags; a sent parent stays immutable. It does not recompute total charges or original total due for a receipt. (`src/endpoints/payments/payment-logic.js:77`, `src/endpoints/payments/payment-logic.js:260`, `src/endpoints/writeOffs/writeOffs-logic.js:75`.)
3. Billing's payment contribution is the sum of period payments **without** an invoice link. Invoice-linked payments have already moved the outstanding snapshot. A separate payments-received total includes all period payment rows for display. An uninvoiced payment counts toward the retainer subtotal if it has a `retainer_id` or a `[retainer_draw:N]` marker in its note, regardless of the payment method label. (`src/endpoints/invoice/createInvoice/invoiceCalculations/paymentsCalculations.js:22`.)
4. Current-chain invoice write-offs also already moved outstanding balance and are not deducted again. Older absorbed-chain write-offs may contribute a period credit. Job/general credits contribute to the write-off line when shown, or reduce job totals when hidden. Invoice-linked credits are excluded before hidden job grouping, including when they share a job with new work ([F8](../_review/findings.md#f8), fixed). (`src/endpoints/invoice/createInvoice/invoiceCalculations/writeOffCalculations.js:23`, `src/endpoints/invoice/createInvoice/invoiceCalculations/transactionCalculations.js:52`.)
5. `amountDue = outstandingBalance + transactionTotal + paymentTotal + writeOffTotal`. `amountDueBeforeRetainers = amountDue - retainerPaymentTotal`. Remaining retainer is shown separately and is **not** automatically subtracted again. Retainer display sums only the latest row of each chain that is active and nonzero. (`src/endpoints/invoice/createInvoice/invoiceCalculations/totalInvoice.js:4`, `src/endpoints/invoice/createInvoice/invoiceCalculations/retainerCalculations.js:33`.)
6. Example: old debt $500, applied receipt -$120, applied invoice write-off -$30, new unbilled work $200, and an uninvoiced retainer-funded payment -$40 produce $350 outstanding and $510 due (`350 + 200 - 40`). The received-payment display includes the $120 and $40; it is not another $160 subtraction. This follows the preceding calculators. (`src/endpoints/invoice/createInvoice/invoiceCalculations/paymentsCalculations.js:6`, `src/endpoints/invoice/createInvoice/invoiceCalculations/totalInvoice.js:4`.)
7. Six-minute rounding belongs to time charges, not receipt amounts. In automatic timesheet ingestion: `quantityHundredths = ceil(minutes/6)*10`; `rateCents = round(rate*100)`; `totalCents = round(quantityHundredths*rateCents/100)`. Quantity is hundredths/100 and total is cents/100. Thus 68 minutes becomes 1.2 hours; at $137.50/hour it is $165.00. (`src/endpoints/timesheets/auto-ingest-orchestrator.js:541`.)

## 7. Create, edit, delete, locks, and audit trail

Manual payment, retainer, and write-off cores run inside one transaction; a passed-in transaction is reused. They lock the owning `customers` row with `FOR NO KEY UPDATE`, scoped by account. For edits/deletes, the owner comes from the stored ledger row. This serializes participating writers for that customer. It does not make unrelated code or the nontransactional pending soft-delete path atomic. (`src/endpoints/payments/ledger-helpers.js:21`, `src/endpoints/payments/ledger-helpers.js:62`, `src/endpoints/payments/ledger-helpers.js:75`, `src/endpoints/pendingPayments/pendingPayments-router.js:112`.)

Use `clock_timestamp()` after acquiring the lock for new ledger rows. Transaction-start `now()` could place a writer that waited for billing before the statement timestamp. Billed-data checks remain inside PostgreSQL to preserve submillisecond precision: an event at or before the newest parent is billed. Payments/write-offs use their linked invoice snapshot as the event anchor, falling back to their own row if no snapshot exists. Retainer draw movement has its own billed-row check. (`src/endpoints/payments/ledger-helpers.js:30`, `src/endpoints/payments/ledger-helpers.js:119`, `src/endpoints/payments/payment-logic.js:201`, `src/endpoints/payments/payment-logic.js:226`, `src/endpoints/writeOffs/writeOffs-logic.js:36`.)

The billed helper returns false with no valid newest-parent ID, no matched SQL row, or a null timestamp comparison (`COALESCE(...,false)`). It does not infer a historical billing event from amount, entered date, or note alone. (`src/endpoints/payments/ledger-helpers.js:119`, `src/endpoints/payments/ledger-helpers.js:143`.)

A payment/write-off snapshot clones the latest invoice row, removes its ID, joined address fields, and creation timestamp, and sets root parent, remaining balance, paid flag, and paid date. Copied invoice totals, creator and notes are otherwise inherited; an unissued parent mirror receives the signed total change separately; sent parents do not. A child is a balance event, not a separately issued new invoice or a recomputed full statement. The paid flag is true only at rounded zero; reopening sets paid date to null. (`src/endpoints/payments/payment-logic.js:77`, `src/endpoints/payments/payment-logic.js:316`.)

Amount edits and deletes require the affected invoice child to be newest in its chain. Metadata-only payment/write-off edits can leave an older unbilled child's amounts alone. Billed rows are refused; NSF uses a new positive event on the current chain. Direct edits of unissued retainer chains shift balances by a starting-amount delta; any affected sent row refuses. See the feature documents for exact refusals. (`src/endpoints/payments/payment-logic.js:820`, `src/endpoints/payments/payment-logic.js:893`, `src/endpoints/payments/payment-logic.js:1012`, `src/endpoints/retainer/retainer-logic.js:85`, `src/endpoints/writeOffs/writeOffs-logic.js:143`.)

Billing first reads pricing inputs and a ledger fingerprint in one read-only repeatable-read snapshot. Finalization builds PDFs/ZIPs, then locks the account and customers in sorted order, rechecks duplicate/same-day rules and fingerprint, inserts a new parent, absorbs the exact carried chains, and stamps listed unbilled transactions/payments with the invoice ID. It checks affected row counts. It records write-off and retainer membership explicitly, even though it does not change their invoice foreign-key fields. (`src/endpoints/invoice/createInvoice/billingSnapshot.js:27`, `src/endpoints/invoice/invoiceDataInsertions/dataInsertionOrchestrator.js:46`, `src/endpoints/invoice/invoiceDataInsertions/dataInsertionOrchestrator.js:70`, `src/endpoints/invoice/invoiceDataInsertions/dataInsertionOrchestrator.js:200`.)

Absorption zeroes every row in each carried chain and appends the destination marker. Historical flags and charge totals can remain. New statement balances retain the signed ledger totals, and zero total due marks the new parent paid. Export keys contain a run ID and customer ID. S3 export generation precedes the database transaction; it is not a cross-service atomic commit. Manual payment/retainer/write-off cores themselves make no S3 or notification call. (`src/endpoints/invoice/invoice-service.js:509`, `src/endpoints/invoice/invoiceDataInsertions/dataInsertionOrchestrator.js:225`, `src/endpoints/invoice/invoiceDataInsertions/dataInsertionOrchestrator.js:248`, `src/endpoints/payments/payment-logic.js:428`, `src/endpoints/retainer/retainer-logic.js:55`, `src/endpoints/writeOffs/writeOffs-logic.js:75`.)

Audit evidence consists of creator/timestamps, snapshots and notes, plus billing-review correction records for cascade edits. Ordinary updates preserve the original creator and usually mutate the existing row; accepted deletes remove ledger rows. This is not a universal append-only journal. Payment, retainer, write-off and work mutations refresh display tables after commit; failed refresh returns committed success with a reload warning. (`src/endpoints/payments/payment-logic.js:273`, `src/endpoints/payments/payment-logic.js:820`, `src/endpoints/payments/payment-logic.js:976`, `src/endpoints/billingReview/cascadeEdit.js:676`.)

## 8. Invariants and tests

These are assertions found in source tests, not test results from this documentation run.

| Invariant | Test evidence |
| --- | --- |
| Signed payment totals and single-count invoice write-offs | `test/endpoints/payments/payment-integrity.spec.js:23`, `test/endpoints/payments/payment-integrity.spec.js:50`, and `test/endpoints/invoice/review-writeoff.spec.js` for same-job current/absorbed-chain credits ([F8](../_review/findings.md#f8)). |
| Billed timestamps compare in SQL; creator/links are protected | `test/endpoints/payments/payment-integrity.spec.js:138`, `test/endpoints/payments/payment-integrity.spec.js:159`, `test/endpoints/payments/payment-integrity.spec.js:194`. |
| Newest-date chains, same-day independent roots, no reopening all-absorbed newest chains | `test/integration/payment-reversal.integration.spec.js:1461`, `test/integration/payment-reversal.integration.spec.js:1486`, `test/integration/payment-reversal.integration.spec.js:1505`. |
| Microsecond statement boundary and job ownership | `test/integration/payment-reversal.integration.spec.js:1534`, `test/integration/payment-reversal.integration.spec.js:1592`. |
| Billing snapshots and lifecycle | `test/integration/finalize-snapshot.integration.spec.js:1`, `test/integration/month-end-lifecycle.integration.spec.js:1`. |
| Retainer-funded transaction seams and billed correction recomputation | `test/integration/transactions-ledger-seams.integration.spec.js:1`, `test/integration/cascade-edit-recompute.integration.spec.js:1`. |

## 9. Known limitations and open decisions

The current review report separates code repairs from historical accounting decisions. Its section 3 lists same-day duplicate statements, 61 write-offs across 28 customers needing double-credit review, adopted payment-sign decisions plus 14 exceptions, parent/child mirror drift, jobless/cross-customer historical work, stale unbilled work, a customer-228 retainer anomaly, job-family total drift, and internal customers 5/6. These are report findings, not repairs performed by this documentation task. Historical repair, period locks, adjustment-only corrections, voids instead of deletes, persistent billing-run records, and charge-based aging remain policy/design decisions. (`scripts/review-2026-09/FINAL_REPORT.md:45`, `scripts/review-2026-09/FINAL_REPORT.md:59`.)

Finalization skips negative customer balances unless explicitly selected with includeCreditStatement:true; selected credits carry forward once. Same-day finalization is skipped unless explicitly allowed. Statement-date aging remains the existing AR convention. (`src/endpoints/invoice/invoice-router.js:263`, `src/endpoints/invoice/invoice-router.js:315`, `scripts/review-2026-09/FINAL_REPORT.md:56`.)

Report section 6 requires a rehearsed, backed-up migration rollout: reviewed 019 decisions, 020 immutable storage slugs immediately before the backend with no account-creation gap, and 021 file ownership before the backend followed by reviewed backfill/verification. Backend deployment must precede the frontend relying on atomic pending approval and the retired PUT route. Review `INTERNAL_CUSTOMER_IDS` and `BILLING_TIMEZONE=America/Phoenix`. Production application of those steps is **not determined from the code**. (`scripts/review-2026-09/FINAL_REPORT.md:67`, `migrations/README.md:117`.)

Nine specific documentation-review findings are recorded in [consolidated findings](../_review/findings.md). They include a duplicated credit, Lambda loss paths, file identity/deletion problems, an approval/delete race, an upload-trigger mismatch, a job-version total error, and the owner-role mismatch. The original documentation pass made no application changes; executed fixes and regression evidence are recorded in the F8–F22 and F23–F39 remediation logs.

## Completion summary

Coverage: **0 owned endpoint contracts**. See the [endpoint index](../README.md#endpoint-index) and [consolidated findings](../_review/findings.md).

## Pass 2 request safety

Create/update requests validate their raw object before coercion (`src/utils/ledgerInput.js`). A submitted payment, write-off or retainer amount must be a positive number or decimal string from 0.01 through 99999999.99 with at most two decimal places. Negative, zero and sub-cent inputs return HTTP 400 before any write. Booleans/arrays/objects are refused. Customer IDs must be positive integer scalars; malformed nonempty optional selections refuse instead of becoming null. Dates must be real YYYY-MM-DD calendar dates or supported ISO timestamps. Required text cannot be blank; bounded text is limited to the schema character count, and notes must be text without null characters. These input errors return real HTTP400 and make no writes. Omitted optional update fields retain their documented meaning.

After a successful commit, a failed list refresh returns HTTP200 with `status:200`, `committed:true`, and a warning to reload without resubmitting. The write remains committed. Ordinary successful responses keep their existing tables. Tests: `scenario-what-if-01-values`, `02-retries` and `06-boundaries`.


## Owner run 2 — retainers and duplicate review

Run 2 adds append-only `retainer_events` and `duplicate_history` (migration 024). Signed retainer delta: refund/decrease positive, increase negative; current negative credit plus delta must remain ≤0. Events change available credit only, never debt a second time. Audit drawn = original credit − current credit − signed event deltas. Statement inclusion uses server creation after the last statement marker, not effective event date. Event snapshots remain immutable even before issuance. Duplicate flags/dismissals are nonfinancial; removal uses existing customer-locked cores. See [retainer events](retainers-and-prepayments.md) and [duplicate review](duplicates.md).

## Owner run 3 — signed credit carry-forward

Each current chain contributes its latest signed balance, regardless of historical parent/child paid flags. Absorption closes either sign; negative means credit and paid-in-full is true only at zero. No payment is created to issue a credit. Unselected customers retain pending work/credits/events and their previous statement marker. Engine and Audit include the same unbilled components; AR matches their billed component. Six-minute duration billing and raw-time analytics are documented path by path in the [owner record](../decisions/2026-09-24-owner-decisions.md#run-3-time-increment-audit).


## Owner decision 6 — hard Audit Record

Migration026 captures changes to this feature's audited customer/financial records through database triggers, including indirect writes, imports and deletes, with session actor/name, source, reason, request correlation and field-level before/after evidence. Rollbacks leave no events. The client profile **Audit Record** tab (Admin/Super Admin only) is separate from AI Audit and provides deterministic rolling balances, history, verified immutable PDF creation and exact reopening. See [the audit ledger contract](../platform/audit-ledger.md) for table coverage, API errors, historical reconstruction and integrity limits. Draft invoices remain editable and write nothing to the ledger; **finalize means sent and locked**. Existing narrow exception and retainer/duplicate rules remain in force.

## Run 5 presentation

Run 5 changes only Audit Record presentation. Client-facing USD uses `$1,234.56` and signed credits `-$1,234.56`; Debit/Credit columns are positive magnitudes and retainer funds are positive availability. Stored signs and rolling-balance replay are unchanged. Invoice issuance remains informational, and retainer draws remain counted once. See [Audit Record](../platform/audit-ledger.md).

## H1 business scope (2026-09-26)

Financial scope is `(account, client, billing business)`. B is the signed current billed balance for that business, U eligible unbilled work, P pending signed adjustments, and N the next statement. Held funds remain separate. Compare Create Invoice and Account Audit on N and AR on B, within the same scope; all-business totals sum the separate company results. New entries carry an explicit entity, inherited child snapshots stay in that entity, and unknown imported work stays held. Legacy sidecars and opening positions preserve source records; reviewed splits substitute for their source chain, never add another charge.

[Business entity contracts and rules](../platform/billing-entities.md) and [H1 results](../decisions/2026-09-26-run-H1-results.md) supersede earlier account-wide scope descriptions.


## H2 update — 2026-09-26

H2 adds immutable obligations/applications beneath the rolling statement ledger; it does not replace current child snapshots or absorption markers. B is positive remaining obligations less already-issued credit. N=B+U+P remains the pre-credit next statement. Held receipt credit is shown separately and used once at finalization; new receipt gross is never summed together with its allocation rows as cash. Original obligation dates survive every carry-forward. Every subledger write is audited with actor/source/reason. See [receipt rules](receipts-and-obligations.md).


## H3 update — 2026-09-26

H3 correction_postings append signed changes to the current invoice carrier without masquerading as cash/write-offs. Credit memos/voids reduce it; memo reversals and issued-credit refunds increase it. Held-receipt refunds affect held funds only. New rows/PDFs lock at finalize and use reasoned compensating entries.

[Correction contracts](../ledger/invoice-corrections.md) and [H3 results](../decisions/2026-09-26-run-H3-results.md).

## H5 reporting identities

Work/WIP is not issued revenue. New statement charge components are gross billed, prebill concessions/credit memos/void components produce net billed, and receipt-backed applications are collected. Balance forward/child snapshots never become another bill; deposits, transfers, noncash credit and refunds retain separate source kinds. Cohort margin uses captured actual-hour cost; historical cost estimates are immutable and labeled, unknown cost suppresses margin. Historical worked-for tracker attribution never changes default-billed balances. [Definitions and formulas](../invoicing/analytics.md#4-definitions-and-reconciliation), [hand oracle](../scenarios/H5-honest-analytics.md).
