# Create-invoice engine

**H6 navigation:** Billing → Create invoices: `/billing/create`. Existing entity, recurring, credit-statement and finalize controls remain. [Route/permission and bookmark rules](../platform/workspace-navigation.md).

## Owner decision update — 2026-09-25

Rolling arithmetic is unchanged. Issued parents remain original evidence, while latest child snapshots carry receipts, write-offs, reversals and closing absorption. A new statement does not sum those historical parents. Finalize captures immutable rendering/membership after stamping. Negative statements are displayed as credit and require individual explicit selection to finalize; the signed credit carries forward once. [Owner decisions](../decisions/2026-09-24-owner-decisions.md).


## 1. Purpose and UI

The engine builds the next rolling statement from existing balances, unbilled work and payments/write-offs entered since the last statement. UI route: `/billing/create`. Page: `../DS2_Frontend/src/Pages/Invoices/CreateNewInvoice/CreateNewInvoices.js:17`; grid wrapper: `../DS2_Frontend/src/Pages/Invoices/InvoiceGrids/CreateInvoiceGrid.js:5`; route: `../DS2_Frontend/src/Routes/GroupedRoutes/InvoiceRoutes/InvoiceRoutes.js:26`. The customer profile also requests a balance preview with all output flags false. Source: `../DS2_Frontend/src/Pages/Customer/CustomerProfile/CustomerProfile.js:44`.

Source review date: 2026-09-24. The original review inspected tests; executed local remediation checks are in the [F8–F22 log](../_review/fixes-F8-F22.md). Backend paths are relative to DS2_Backend; frontend paths begin with ../DS2_Frontend. The schema snapshot is the baseline, supplemented by later migrations, especially storage_slug. This does not establish live database state. Source: `migrations/README.md:12`.

## 2. Access rules

Invoice endpoints require authentication and one of the exact backend roles `manager`, `admin`, `super admin`, `owner`. Roles are reread from the database and lowercased. The access-token cookie takes precedence over a Bearer token; authentication verifies the JWT and loads the current user by its subject email. Missing/invalid/expired/unresolvable authentication returns HTTP 401; disallowed roles return 403. Sources: `src/app.js:138`, `src/endpoints/auth/jwt-auth.js:7`, `src/endpoints/auth/jwt-auth.js:18`, `src/endpoints/auth/jwt-auth.js:64`, `src/endpoints/auth/jwt-auth.js:94`.

enforceAccountId requires numeric accountID to be an integer equal to session account_id. Missing user/account context returns 401; bad/foreign account returns 403. No self-or-privileged check is registered on userID. Finalization records req.user.user_id, with a URL fallback only if absent. Sources: `src/endpoints/invoice/invoice-router.js:5`, `src/endpoints/auth/account-scope.js:7`, `src/endpoints/invoice/invoice-router.js:242`.

The frontend manager gate permits manager, admin, super admin and owner. Fixed finding [F37](../_review/findings.md#f37) records the corrected role mismatch. Source: `../DS2_Frontend/src/Routes/ManagerAndAdminProtectedAccess.js:9`.

## 3. API reference

Unexpected database failure in the role middleware can return HTTP 500 through the global handler. Source: `src/endpoints/auth/jwt-auth.js:77`, `src/app.js:178`.

The eligibility route also has the general 300 requests/minute limiter: HTTP 429 when exceeded, skipped in tests or with DISABLE_RATE_LIMIT. Malformed JSON returns 400; JSON over 1 MB returns 413. Sources: `src/app.js:70`, `src/app.js:94`, `src/app.js:100`, `src/app.js:178`.

### GET /invoices/createInvoice/AccountsWithBalance/:accountID/:invoiceID

| Item | Contract |
|---|---|
| Method | GET |
| Path | `/invoices/createInvoice/AccountsWithBalance/:accountID/:invoiceID` |
| Path | accountID required and scoped; invoiceID is a required route segment but ignored. |
| Query/body | `workThroughDate` (optional YYYY-MM-DD on or before the billing date; 400 otherwise). `checks` (optional): absent or `full` = the complete response; `deferred` = progressive loading (below); any other value = 400. No pagination, sorting or search. |
| Success | HTTP 200, header `X-Billing-Date: YYYY-MM-DD` (the billing day the response was computed for; see progressive loading), body `{outstandingBalanceList:{activeOutstandingBalancesData:{activeOutstandingBalances,grid}},message,status:200}`. Customer rows contain eligibility totals, last invoice information, billed_today and last_audit_at for a matched completed audit. |
| Errors | 401/403/429 above. Unexpected eligibility/grid failures reach the global **HTTP 500** handler. The batch recalculation has its own catch: one calculation/query failure leaves invoice_total=0 for every listed customer. Audit lookup failures are also swallowed, leaving last_audit_at null. |
| Evidence | `src/endpoints/invoice/invoice-router.js:155`, `src/endpoints/invoice/invoice-router.js:172`, `src/endpoints/invoice/invoice-router.js:213`. |

### Progressive loading: the grid first, the pre-bill checks second (Trello #56)

Each grid row carries a `checks` column: `{ count, codes, status }`, the pre-bill warnings (open draft, late work, lines the rules say are not billable, wrong business job, wrong tax-year job, bill-day write-off double credit). They are warnings only. They contain no money figure and never block submission. Computing them (`explain-service.preBillChecks`) takes about 0.6–0.9 s of the ~1.85 s grid response on production-sized data. So the grid can be loaded in two steps:

1. `GET /invoices/createInvoice/AccountsWithBalance/:accountID/:invoiceID?checks=deferred[&workThroughDate=…]` skips the pre-bill checks phase entirely (neither its load nor its logic runs). The response is byte-for-byte the complete response except each row's `checks` (on `activeOutstandingBalances` and on `grid.rows`), which is `{ count, codes, status: 'pending' }`. Here `codes` are provisional row indicators taken from the row's own columns (`open_draft` when `openDraftId` is set, `late_work` when `lateCount > 0`). The final checks can drop them: for example, `attachLateWork` counts late billable lines without the detector's period and job-eligibility filters. Money reads, read order, locking, rows, row order, columns and every other field are unchanged.
2. `GET /invoices/createInvoice/preBillChecks/:accountID/:userID?customerIds=…&entityIds=…[&workThroughDate=…][&billingDate=…]` returns the real checks for those rows, computed for the grid's billing period (guaranteed when `billingDate` is echoed, see below).

**Billing date header.** Every 200 grid response, full or deferred, carries the header `X-Billing-Date: YYYY-MM-DD`. This is the firm's billing day the response was computed for (`billingDateToday()` at the start of the request). The body is unchanged. CORS exposes the header (`src/app.js`). The checks route accepts this value back as `?billingDate=`; the frontend should always send it. If `billingDate` is omitted, the route uses its own billing day (`billingDateToday()` at the start of its request, exactly as the grid does) and applies no midnight guard. If it is sent and the billing day has changed since the grid loaded (the two requests straddle billing midnight, even with an explicit `workThroughDate`, because the period also admits recurring charges dated up to the billing date), the route checks nothing and answers 409 `BILLING_DATE_CHANGED`. The frontend then reloads the grid. So, with `billingDate` echoed, checks are never computed for a period other than the grid's.

| Item | Contract |
|---|---|
| Path | accountID required and scoped (same guard as the grid); userID is a required route segment but ignored (the session identifies the user). Same `/invoices` auth: requireAuth, Manager/Admin, entity middleware. |
| Query | `billingDate` (optional, recommended): the grid response's `X-Billing-Date`, echoed; omitted = the request's own billing day, without the 409 guard. `customerIds` and `entityIds`: comma-separated parallel lists, one entry per customer/business pair (`customer_id`, `billing_entity_id`; an empty entity entry = no business). Several grid rows can share one pair (eligibility joins active customer addresses); send each pair once. At most **500** entries per request: send larger grids in batches, which may run concurrently. Duplicate pairs are answered once. `workThroughDate`: the same value the grid was loaded with (omit it if the grid omitted it). In a business-scoped request (`?entityId=`), every entityIds entry must be that business. |
| Success | HTTP 200, header `X-Billing-Date` (the same day), body `{ checksByRow: { '<customer_id>:<billing_entity_id>': { count, codes, status } }, message, status: 200 }`. There is one key per distinct requested pair, in first-occurrence order. The key is the grid's own (`${customer_id}:${billing_entity_id ?? ''}`). Each value is exactly the object the complete grid route puts on every row with that key: `status: 'ok'` with the detectors' codes, or `status: 'unavailable'` with the row-proven codes when the detectors fail (still HTTP 200). |
| Errors | 400 for an empty or malformed `billingDate` (an omitted one is not an error), missing or malformed ids, lists of different lengths, more than 500 entries, a bad `workThroughDate` (including one after `billingDate`) or an entity outside the selected business. 409 `{ status: 409, code: 'BILLING_DATE_CHANGED', billingDate: '<today>' }` (plus header `X-Billing-Date: <today>`) when a sent `billingDate` is not today's billing day. The 400s and the 409 are returned before the handler's own reads (ownership, late work, pre-bill detectors). The mounted `/invoices` middleware runs first and may already have read, for example the entity middleware's `billing_entities` lookup for `?entityId=`. 404 when a customer or business is not in this account. 500 when the ownership or late-work read fails. 401/403/429 as for the grid. |
| Same inputs | The route builds each row from the same functions the grid uses: `attachLateWork` supplies `lastWorkThrough`, `openDraftId` and `lateCount`, the only row fields the detectors read besides the two ids. It then calls the same `explain-service.preBillChecks` (with the same early-started load, `preloadPreBillRows`) for the same billing period, and wraps the result with the same helper (`createInvoice/gridChecks.js`, shared by both routes). A row's checks depend only on that row's own data, so batching or reordering rows never changes them. |
| Evidence | `src/endpoints/invoice/invoice-router.js` (both routes), `src/endpoints/invoice/createInvoice/gridChecks.js`, `test/endpoints/invoice/progressive-checks.spec.js`, `scripts/perf/compare-prebill.js` (progressiveTimings). |

**Frontend contract.**

- Load the grid with `?checks=deferred` and render it at once. Keep the response's `X-Billing-Date` header. Rows whose `checks.status` is `'pending'` show a loading chip. They may show their pending codes (`open_draft`, `late_work`) as provisional indicators only. They are not final.
- Then request the preBillChecks route for the displayed rows' distinct `customer_id`/`billing_entity_id` pairs (batches of ≤ 500), with `billingDate` = that header and the same `workThroughDate` and business selection. Replace each row's **entire** `checks` object with `checksByRow[`${customer_id}:${billing_entity_id ?? ''}`]`. Do not merge: a provisional code that the final answer omits disappears.
- On 409 `BILLING_DATE_CHANGED` from any batch, discard every pending answer and reload the whole grid (the money figures were computed for the previous billing day too). Then repeat step 2 with the new header.
- If a batch fails otherwise (non-200 or network error), set only the rows of **that batch** in the current grid load to `{ ...checks, status: 'unavailable' }`, which is what the full grid shows when its detectors fail. Do not show a clean result. Rows of other batches keep `'pending'` until their own answer arrives (or fails). A batch sent for a previous grid load changes nothing, whether it answers or fails.
- If the user reloads the grid or changes the work-through date or business before the answer arrives, discard the stale answer.
- Submission never depends on checks.

The checks reflect the data at the time of the second request, not the grid's. The full route never read its phases in one snapshot either (each read is its own short read-only transaction), and the checks are advisory. Clients that send no `checks` parameter get the complete response as before.

The [generation and finalization contract](month-end-finalize.md#3-api-reference) owns all POST modes: compute-only, draft, CSV and final. This guide owns the eligibility read and the shared calculation engine.

## 4. Data model

| Table | Fields and use |
|---|---|
| accounts, account_information | Identity, storage_slug/logo, pay-to address, account_statement, account_interest_statement. Active MAILING account information is left joined. |
| customers, customer_information | IDs/account, names, active flag; active MAILING contact/address and customer_info_id. |
| customer_invoices | IDs/parent, invoice_number/date, created_at, remaining_balance_on_invoice, paid flag/date and monetary components. NULL parents are statements; children are snapshots. Marker reads also accept legacy self-parent rows. |
| customer_transactions | Account/customer/job/invoice IDs, transaction_date, billable flag, total_transaction, quantity/rate, retainer_id. New work has invoice ID NULL. |
| customer_jobs, customer_job_types | Description/type for groups. Actual transaction job ID, not family root, defines a group. |
| customer_payments | Signed payment_amount, payment_date, created_at, form, invoice link, reference. Normal payments/draws are negative; positive reversals raise balances. |
| customer_writeoffs | Negative writeoff_amount, date/created_at, invoice/job links, type/reason. Both links may exist. |
| customer_retainers_and_prepayments | Root/child history, signed starting/current amounts, active flag, timestamp and IDs. Credit balances normally are negative; latest balance is informational. |
| account_audits | Latest completed audit and comparison totals on the selection screen; not a prerequisite for billing. |
| Evidence | `src/endpoints/invoice/invoice-service.js:162`, `src/endpoints/invoice/invoice-service.js:233`, `src/endpoints/invoice/invoice-service.js:263`, `src/endpoints/invoice/invoice-service.js:288`, `src/endpoints/invoice/invoice-service.js:315`, `src/endpoints/invoice/invoice-service.js:349`, `src/endpoints/invoice/invoice-router.js:183`. |

Calculation does not write markers. Finalization appends `[absorbed_by:INV-YYYY-NNNNN@YYYY-MM-DD]` to old invoices. See [month-end-finalize.md](month-end-finalize.md). Source: `src/endpoints/invoice/invoice-service.js:509`.

## 5. Read logic

### fetchInitialQueryItems

It gets customer IDs from the request map, derives billingYear from billingDate (otherwise server year), fetches last invoice dates and markers, then fetches invoice numbering, pay-to details, mailing contacts, transactions, payments, write-offs, retainer histories and outstanding candidates using Promise.all. It returns these maps without mutations. The caller supplies the database/transaction; the finalize route supplies a consistent snapshot. Source: `src/endpoints/invoice/createInvoice/createInvoiceQueries.js:10`.

| Read | Membership, joins and order |
|---|---|
| Last date | MAX(invoice_date) per selected customer/account; parent NULL or own ID. `src/endpoints/invoice/invoice-service.js:183`. |
| Last marker | DISTINCT ON customer, same root definitions; invoice_date DESC, created_at DESC, ID DESC. `src/endpoints/invoice/invoice-service.js:207`. |
| Invoice number | Account, NULL parent, exact INV-year-five-digits pattern; greatest numeric suffix. `src/endpoints/invoice/invoice-service.js:140`. |
| Customer mailing | Inner join active MAILING customer_information, account conditions on both tables. Map reduction has no ordering; multiple active mailing records can overwrite in unspecified order. `src/endpoints/invoice/invoice-service.js:233`. |
| Transactions | Account/customer IDs, invoice ID NULL; inner jobs and job types. **Inclusive billing-date upper bound**, no lower bound; no billable filter; missing jobs disappear. No ordering. Transaction columns selected last preserve their customer identity. `src/endpoints/invoice/invoice-service.js:263`. |
| Payments | Account/customer and statement gate below; left invoice join for number; all forms, linked or unlinked. No ordering. `src/endpoints/invoice/invoice-service.js:288`. |
| Write-offs | Account/customer and same gate; left linked invoice, root via COALESCE(parent,id), job/type; exposes linked_chain_invoice_date. No ordering. `src/endpoints/invoice/invoice-service.js:315`. |
| Retainers | All account/customer history, no date cutoff; created_at ASC, ID ASC; created_at::text preserves microseconds. `src/endpoints/invoice/invoice-service.js:349`. |
| Outstanding candidates | Account/customer NULL parents, created_at DESC then ID DESC; children by parent ID in the same order, without repeating account_id on that child query. Skip parent dates older than latest statement date. `src/endpoints/invoice/invoice-service.js:377`. |

### Statement membership

A payment/write-off belongs to the next statement when **created_at > newest parent created_at**. Its business date does not decide membership. When the marker includes an ID, SQL compares against that parent's timestamp in a scalar subquery, preserving microseconds. Equal timestamps are excluded. Legacy markers without a timestamp use created_at >= last invoice date. Never-billed customers have no gate. Source: `src/endpoints/invoice/invoice-service.js:1`.

Exception: an auto `Retainer` payment bills on the same statement as its retainer-funded entry. The payment note carries `[retainer_draw:D]`, where D is the entry's `retainer_id`. While that entry is unbilled, the payment uses the entry's work-period gate (`workPeriod.restrictWork`: work-through date, recurring fees through the billing date, frozen draft allow-list). If the entry is dated after the billing day, its payment is held back with it. Once the entry is inside the period, the unstamped payment is selected even though it was created before the newest statement. Finalize does not lock a held-back payment as a member of a statement that did not bill it (`sentInvoiceLocks.captureIssue`). Account Audit applies the same rule. Before this change, the payment was credited and locked on today's statement while the charge billed in full later. Source: `invoice-service.getPaymentsByCustomerID`, `unbilledLinkedCharge`.

After a parent at 10:00:00.123400, a payment created at 10:00:00.123500 qualifies even if payment_date is yesterday. A payment at exactly the parent's timestamp does not. Sources: `src/endpoints/invoice/invoice-service.js:17`, `test/endpoints/accountAudit/statement-gate.spec.js:1`.

### Outstanding chains

A childless parent qualifies with any nonzero signed remaining balance. A newest child at zero and paid=true closes the chain. Children arrive newest first, followed by the parent. The calculator keeps only the first row per invoice number, checks invoice_date <= lastInvoiceDate, excludes zero/absorbed rows, and sums signed latest balances. Historical paid flags or zero rows cannot erase a later negative or reopened snapshot. Sources: `invoice-service.js` and `outstandingInvoicesCalculations.js`.

## 6. Calculations

For each customer, calculateInvoices performs these steps. Source: `src/endpoints/invoice/createInvoice/invoiceCalculations/calculateInvoices.js:9`.

1. Choose one effective showWriteOffs flag for all calculators. Explicit true/'true' wins; otherwise no unbilled transaction rows plus an invoice-linked pending write-off forces shown mode. hideRetainers=false. Source: `src/endpoints/invoice/createInvoice/invoiceCalculations/calculateInvoices.js:45`.
2. Sum each current chain's latest signed snapshot into the rolling beginning balance, positive or negative. Do not sum all historical issued amounts. Source: `src/endpoints/invoice/createInvoice/invoiceCalculations/outstandingInvoicesCalculations.js:10`.
3. Sum **uninvoiced** gated payments into paymentTotal; all gated payments into paymentsReceivedTotal for display; uninvoiced forms exactly 'Retainer' or 'Prepayment' into retainerPaymentTotal. Linked payments already affected their chain. Source: `src/endpoints/invoice/createInvoice/invoiceCalculations/paymentsCalculations.js:6`.
4. Select latest retainer snapshot per root using exact timestamp text where available, then timestamp milliseconds/ID fallback. Keep is_retainer_active !== false and nonzero current_amount. Sum signed balances; do not automatically draw them. Source: `src/endpoints/invoice/createInvoice/invoiceCalculations/retainerCalculations.js:3`, `src/endpoints/invoice/createInvoice/invoiceCalculations/retainerCalculations.js:33`.
5. Group transactions by actual job ID. Preserve all rows for later stamping; sum only billable total_transaction. Hidden mode nets only invoice-unlinked write-offs into jobs; invoice-linked credits never reduce job totals. Uninvoiced write-offs without new work create adjustment-only groups; null job uses General credit. Shown mode leaves job charges gross. Source: `src/endpoints/invoice/createInvoice/invoiceCalculations/transactionCalculations.js:20`, `src/endpoints/invoice/createInvoice/invoiceCalculations/transactionCalculations.js:52`.
6. Unlinked write-offs reduce the bill. Linked write-offs on the current/newer statement date do not reduce it again. Linked write-offs on older chains are next-bill credits. Missing last/root dates fall back to crediting. Shown mode counts all eligible credits here; hidden mode counts only invoice-linked eligible credits here because unlinked credits are in jobs. Source: `src/endpoints/invoice/createInvoice/invoiceCalculations/writeOffCalculations.js:23`.
7. writeOffsListedTotal sums printed records, which can differ from writeOffTotal. Shown mode prints all gated write-offs; hidden mode prints invoice-linked ones. Source: `src/endpoints/invoice/createInvoice/invoiceCalculations/writeOffCalculations.js:54`.
8. A separate transaction-retainer diagnostic sums unbilled transactions linked to retainers, including nonbillable rows, and returns a negative absolute total. It does not affect invoiceTotal. Sources: `src/endpoints/invoice/createInvoice/invoiceCalculations/transactionRetainerPaymentCalculations.js:6`, `src/endpoints/invoice/createInvoice/invoiceCalculations/totalInvoice.js:4`.
9. **invoiceTotal = outstandingInvoiceTotal + transactionsTotal + paymentTotal + writeOffTotal.** preRetainerInvoiceTotal = invoiceTotal - retainerPaymentTotal; retainerAppliedToInvoice = retainerPaymentTotal; remainingRetainer = retainerTotal. Source: `src/endpoints/invoice/createInvoice/invoiceCalculations/totalInvoice.js:4`.

The engine sums stored transaction totals without re-pricing or six-minute rounding. The final invoice total and pre-retainer total are rounded to cents before classification, preventing a floating-point residue from appearing as a credit. Persistence rounds monetary invoice columns to cents; PDFs format with toFixed(2). Sources: `src/endpoints/invoice/createInvoice/invoiceCalculations/transactionCalculations.js:83`, `src/endpoints/invoice/invoiceDataInsertions/dataInsertionOrchestrator.js:8`. Six-minute ingestion/manual-apply calculations are in [billing-review.md](billing-review.md).

### Worked example

Latest balance is $350 after a linked -$50 payment. New work is $120 on job A plus $80 on job B. Pending credits are an unlinked job-A write-off -$20, unlinked cash payment -$30, retainer draw payment -$40 and older-chain write-off -$10. Latest active retainer balance is -$160.

| Component | Hidden write-offs | Shown write-offs |
|---|---:|---:|
| Beginning balance | 350 | 350 |
| Services | (120 - 20) + 80 = 180 | 120 + 80 = 200 |
| Payments affecting new bill | -30 - 40 = -70 | -70 |
| Separate write-offs affecting new bill | -10 | -20 - 10 = -30 |
| Balance due | **450** | **450** |
| Pre-retainer subtotal | 450 - (-40) = 490 | 490 |
| Retainer applied | -40 | -40 |
| Remaining retainer, informational | -160 | -160 |

If the linked -$50 payment passed the gate, displayed Payments Received is -$120, while only -$70 enters the new total. It is already represented in the $350 beginning balance. Formula sources: `src/endpoints/invoice/createInvoice/invoiceCalculations/paymentsCalculations.js:11`, `src/endpoints/invoice/createInvoice/invoiceCalculations/writeOffCalculations.js:23`, `src/endpoints/invoice/createInvoice/invoiceCalculations/totalInvoice.js:4`.

**F8 fixed:** hidden job groups exclude invoice-linked write-offs. Both modes return $140 for $90 already-adjusted beginning balance, $50 new work and an already-applied -$10 write-off. See [F8](../_review/findings.md#f8). Source: `src/endpoints/invoice/createInvoice/invoiceCalculations/transactionCalculations.js:74`.

### Returned calculation groups

| Group | Returned fields |
|---|---|
| outstandingInvoices | outstandingInvoiceTotal; outstandingInvoiceRecords (selected invoice rows). |
| payments | paymentTotal, paymentsReceivedTotal, retainerPaymentTotal, paymentRecords and allPaymentRecords (both contain all gated rows). |
| retainers | retainerTotal and retainerRecords (latest active nonzero snapshots). |
| transactions | transactionsTotal; transactionRecords (jobDescription/customerID/jobID/jobTotal/jobWriteOffTotal/jobWriteOffRecords/transactionRecords per group); allTransactionRecords for stamping. |
| writeOffs | writeOffTotal, writeOffsListedTotal, writeOffRecords; allWriteOffRecords is all gated rows in shown mode, but job-linked rows in hidden mode. Finalize does not stamp this collection. |
| transactionRetainerPayments | transactionRetainerPaymentTotal; transactionRetainerPaymentRecords with retainer_id, underlying records and retainerTotal. Diagnostic total is SUM(-ABS(each retainer group's transaction sum)). |
| Top-level totals | customer_id, lastInvoiceDate, invoiceTotal, preRetainerInvoiceTotal, retainerAppliedToInvoice, remainingRetainer. |
| Evidence | `src/endpoints/invoice/createInvoice/invoiceCalculations/calculateInvoices.js:25`, `src/endpoints/invoice/createInvoice/invoiceCalculations/paymentsCalculations.js:38`, `src/endpoints/invoice/createInvoice/invoiceCalculations/transactionCalculations.js:97`, `src/endpoints/invoice/createInvoice/invoiceCalculations/writeOffCalculations.js:54`, `src/endpoints/invoice/createInvoice/invoiceCalculations/transactionRetainerPaymentCalculations.js:13`. |

invoicesWithDetail adds invoiceNumber, dueDate, billingDate, globalInvoiceNote, invoiceNote, accountBillingInformation, customerContactInformation and companyLogo. skippedCustomers rows contain customer_id, display_name, invoice_number (null for credit skips) and reason. Sources: `src/endpoints/invoice/createInvoice/addDetailToInvoice/addInvoiceDetail.js:119`, `src/endpoints/invoice/invoice-router.js:277`, `src/endpoints/invoice/invoice-router.js:321`.

### Where the retainer draw comes from

For a billable positive transaction explicitly funded by a retainer, the shared transaction writer validates the whole chain belongs to the account/customer. available=round2(max(0,-latest.current_amount)); inactive/empty chains or an amount greater than available are refused. A draw creates a new retainer snapshot with current_amount=round2(previous current_amount+charge), active only while the result is negative. It also creates an uninvoiced payment of -round2(charge), form/reference Retainer, business date from the transaction and an exact draw marker. All of this uses the customer ledger transaction; it happens when work is recorded, not at month-end. Sources: `src/endpoints/transactions/sharedTransactionFunctions.js:117`, `src/endpoints/transactions/sharedTransactionFunctions.js:131`, `src/endpoints/transactions/sharedTransactionFunctions.js:150`, `src/endpoints/transactions/sharedTransactionFunctions.js:200`, `src/endpoints/transactions/sharedTransactionFunctions.js:586`.

Example: a -$200 available balance funding $40 becomes -$160, and a -$40 payment offsets the $40 charge on the next bill. Deducting the remaining $160 again would be wrong. Nonbillable/zero work does not draw. Held-entry apply supplies no retainer and therefore creates no such payment. Source: `src/endpoints/transactions/sharedTransactionFunctions.js:601`, `src/endpoints/billingReview/billingReview-service.js:341`.

## 7. Create, edit and delete

Direct API selection does not require customers.is_customer_active=true; account-owned mailing information and ledger reads still apply. Only the eligibility list filters active customers. Sources: `src/endpoints/invoice/invoice-service.js:233`, `src/endpoints/customer/customer-service.js:1`. Future work is excluded until its performed date is on or before the billing date; see [F14](../_review/findings.md#f14).

Helpers only read. With all output flags false, the route still loads statement/contact/logo detail, but does not export or finalize. Draft/CSV modes generate artifacts. Finalize performs the ledger transaction and absorbs old balances. Full sequence: [month-end-finalize.md](month-end-finalize.md). Source: `src/endpoints/invoice/invoice-router.js:307`, `src/endpoints/invoice/invoice-router.js:342`.

No engine edit/delete API exists. Billed corrections use [billing-review.md](billing-review.md); guarded invoice deletion uses [invoices.md](invoices.md). Sources: `src/endpoints/billingReview/billingReview-router.js:312`, `src/endpoints/invoice/invoice-router.js:59`.

## 8. Invariants, edge cases and test evidence

| Existing spec | Assertions |
|---|---|
| test/endpoints/invoice/engine-units.spec.js | Latest retainer/microseconds; informational retainers; old unbilled work; same-day parents; pending credits; nonbillable stamping; zero invoices; adjustment-only/general credits; common display-mode override; number overflow. Same-job regression coverage is in `review-writeoff.spec.js` ([F8](../_review/findings.md#f8)). |
| test/endpoints/accountAudit/statement-gate.spec.js | Bill-day membership, repeated billing and audit gate parity. |
| test/endpoints/accountAudit/engine-parity.spec.js | Raw-ledger/engine comparisons, issue-time payments and timestamp precision. |
| test/integration/coverage-invoices-audit-ar-analytics.integration.spec.js | HTTP access/scope, eligibility, create modes and envelopes. |
| test/integration/cascade-edit-recompute.integration.spec.js | Engine/audit/AR agreement after billed deltas. |

These are source assertions, not test results from this documentation run.

## 9. Known limitations and open decisions

Missing/cross-customer jobs, missing mailing information, stale unbilled work and duplicate statements need accountant review. The report also records retainer double subtraction and parent-mirror discrepancies. The former open credit policy is settled by owner decision 2: negative finalized balances are skipped unless explicitly selected; selected credits carry forward once. Sources: `scripts/review-2026-09/FINAL_REPORT.md:45`, `scripts/review-2026-09/FINAL_REPORT.md:56`.

Section 6 requires reviewed migrations/backup/cutover, backend before frontend, INTERNAL_CUSTOMER_IDS and BILLING_TIMEZONE=America/Phoenix. Production completion is **not determined from the code**. Source: `scripts/review-2026-09/FINAL_REPORT.md:67`.

Coverage: **1 owned endpoint contracts**. See the [endpoint index](../README.md#endpoint-index) and [consolidated findings](../_review/findings.md).

F8 regression: `test/endpoints/invoice/review-writeoff.spec.js` verifies same-job current-chain and absorbed-chain invoice credits count once in both shown and hidden modes (2 passing). Invoice-linked credits are excluded before all hidden job grouping.


## Owner run 2 — retainers and duplicate review

Query data adds `customerRetainerEvents` using the same exact created-at statement gate as payments. `retainers.events` is descriptive and never included again in `invoiceTotal`. Retainer balances still select the latest root/child. Ledger fingerprint now includes event rows so finalization refuses pricing made before a concurrent event. Pending event-only customers enter eligibility with `retainer_event_count`, including zero-dollar/full-refund customers; frontend Hide zero balances preserves them. Run 3 adds explicit credit selection and signed carry-forward without changing this event-selection gate.

### Run 3 eligibility contract

Rows include `is_credit_statement` and signed `invoice_total`. Bulk selection excludes credit and billed-today rows; either can be selected individually. A negative row sends strict boolean `includeCreditStatement:true` and an issuance reason. Preview does not require this flag; finalize skips negative rows without it, preserving pending activity. Full request/errors and migration025 evidence are in [month-end finalize](month-end-finalize.md) and the [owner record](../decisions/2026-09-24-owner-decisions.md).


## Owner decision 6 — hard Audit Record

Migration026 captures changes to this feature's audited customer/financial records through database triggers, including indirect writes, imports and deletes, with session actor/name, source, reason, request correlation and field-level before/after evidence. Rollbacks leave no events. The client profile **Audit Record** tab (Admin/Super Admin only) is separate from AI Audit and provides deterministic rolling balances, history, verified immutable PDF creation and exact reopening. See [the audit ledger contract](../platform/audit-ledger.md) for table coverage, API errors, historical reconstruction and integrity limits. Draft invoices remain editable and write nothing to the ledger; **finalize means sent and locked**. Existing narrow exception and retainer/duplicate rules remain in force.

## H1 business scope (2026-09-26)

Eligibility and engine queries now execute within one chosen business. The GET eligibility URL contains the fixed `AccountsWithBalance` segment; it is not an account ID and must not bypass entity middleware. The grid previews the same scoped amount the issue engine uses. Newest statement dates, payment/write-off gates, held funds, outstanding chains and stamped work are all business-specific. A latest successful audit badge must match both client and business. Only unresolved post-cutover work is held. Pre-cutover opening work remains in default business, independent of tracker reporting attribution.

[Business entity contracts and rules](../platform/billing-entities.md) and [H1 results](../decisions/2026-09-26-run-H1-results.md) supersede earlier account-wide scope descriptions.


## H2 update — 2026-09-26

The repeatable-read invoice input includes available credit lots and receipt summaries. Preview is read-only. `preCreditInvoiceTotal` retains raw N, while `heldCreditAvailable`, `heldCreditApplied` and `invoiceTotal` describe proposed credit use. The eligibility response exposes corresponding snake_case fields; zero proposed totals remain selectable when credit pays new work. Finalization derives legacy obligations before creating the parent, appends only new net charges, spends oldest available credit against oldest obligations, captures membership and refuses any nonzero obligation/statement reconciliation difference. Gross new charges and adjustments remain separate components.


## H3 update — 2026-09-26

The engine loads unprinted entity-scoped corrections and prints each document once. Their effect is already in current child snapshots, so correctionSummary is informational and never added again. Frozen membership includes the seven H3 tables. Optional credit statements preserve memo/refund lineage.

[Correction contracts](../ledger/invoice-corrections.md) and [H3 results](../decisions/2026-09-26-run-H3-results.md).

## H4 prepare before review

Create Invoice first POSTs `/recurringCustomer/prepare` for the chosen business, then reads this eligibility endpoint. Preparation is capped and visible; failures or catch-up block submission. Read-only GET/preview does not generate a fee. Supported description-only recurring Charges are included even without a job, with their period in the invoice line; preexisting unsupported jobless work is not reclassified. [Recurring billing](../work/recurring-billing.md) explains edit/skip and source attribution. Billing, Account Audit and AR continue to agree per business.

## H10 batched reads

The public eligibility and preview/finalize contracts are unchanged. Eligibility reads only the existing eligible unbilled-work columns needed for its counts and amounts, retaining every owned-label/recurring join. Pricing fetches credit lots/events, each correction table and new receipt headers once for the selected customers, instead of eight reads per client. Receipt gates still compare the exact parent timestamp in PostgreSQL, including microseconds and the original UTC conversion. All original financial calculators, rounding, original-date gates, retainer events and credit selection remain.

Migrations 048/049 make the work and job entity views set-based with the identical explicit → amended scope → original attribution → reviewed resolution precedence and shared-job rule. Every returned row is checked against the unchanged `ds2_effective_entity` function. No application cache is introduced. The existing repeatable-read billing snapshot and full finalize fingerprints/stale refusal are unchanged. [H10 timings and equivalence](../decisions/2026-09-26-run-H10-results.md), [hand oracle](../scenarios/H10-batched-calculations.md).
