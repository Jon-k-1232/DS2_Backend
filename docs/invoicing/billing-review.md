# Billing Review

**H6 navigation:** Time & Work → Work review: `/work/review`; unresolved business assignments: `/work/review/entities` (admin). [Route/permission and bookmark rules](../platform/workspace-navigation.md).

## Owner decision update — 2026-09-25

Cascade edit now checks the statement lock before planning, optional text processing, no-op return or financial changes, then rechecks under the customer lock. Sent transactions return HTTP 409 `SENT_INVOICE_LOCKED` for every edit (including notes/date/job/customer moves). The consolidated row displays Sent — locked and disables Edit. The financial cascade algorithm below remains available only for unissued records; old issued-edit success tests were replaced by stable-evidence refusal tests plus retained unissued recomputation/rollback coverage. Reprocessing/import writes meet the same database barrier. [Exception alternative](invoices.md).


## 1. Purpose and UI

Billing Review resolves unprocessed time-tracker entries (held, or [not processed yet](#unprocessed-queue)) and reviews processed transactions before billing. Route `/work/review` uses `../DS2_Frontend/src/Pages/Transactions/BillingReview/BillingReviewPage.js:6`. Its mounted tabs are NeedsReviewTab and ConsolidatedTab with period='unbilled'. PreInvoiceTab exists in the folder but is not mounted by BillingReviewPage. The edit dialog is components/ReviewBillingDialog.js; cascade effects are displayed by components/CascadeImpactPanel.js. Sources: `../DS2_Frontend/src/Routes/PrimaryRouter.js:151`, `../DS2_Frontend/src/Routes/GroupedRoutes/TimeTrackingRoutes/TimeTrackingRoutes.js:40`, `../DS2_Frontend/src/Pages/Transactions/BillingReview/BillingReviewPage.js:25`. API calls are in `../DS2_Frontend/src/Services/ApiCalls/BillingReviewCalls.js:49`.

## 2. Access rules

The router requires authentication, backend role manager/admin/super admin/owner and enforceAccountId. No enforceSelfOrPrivileged middleware is registered on userID. Held apply, rerun and transaction edits record **req.user.user_id**, never the URL actor. Sources: `src/app.js:159`, `src/endpoints/billingReview/billingReview-router.js:5`, `src/endpoints/billingReview/billingReview-router.js:123`, `src/endpoints/auth/jwt-auth.js:94`, `src/endpoints/auth/account-scope.js:7`.

Every endpoint has HTTP 401 for missing/invalid/expired/unresolvable authentication, 403 for role/account mismatch and 429 at the general 300/minute limit. Non-GET/HEAD requests also have the expensive-route 30/minute limiter. JSON is limited to 1 MB (413); malformed JSON is 400. Unexpected asynchronous failures go to the global error handler (500); coded service errors are mapped below. Sources: `src/app.js:70`, `src/app.js:100`, `src/app.js:111`, `src/app.js:159`, `src/app.js:178`.

AI reruns require TIME_TRACKER_AI_FEATURE_FLAG='on', or 'test' with this account in comma-separated TIME_TRACKER_AI_TEST_ACCOUNT_IDS. Other values/default 'off' deny rerun. Manual held apply has no AI feature-flag requirement. Source: `src/endpoints/timesheets/auto-ingest-runner.js:8`.

## 3. API reference

Unexpected database failure in the role middleware can return HTTP 500 through the global handler. Source: `src/endpoints/auth/jwt-auth.js:77`, `src/app.js:178`.

All paths below include the shown required accountID/userID route segments. userID is a compatibility placeholder. No route in this router deletes a transaction or held entry. Source: `src/endpoints/billingReview/billingReview-router.js:47`.

### GET /billing-review/distinct-entities/:accountID/:userID

| Item | Contract |
|---|---|
| Method | GET |
| Path | `/billing-review/distinct-entities/:accountID/:userID` |
| Inputs | No query/body. |
| Success | HTTP 200 {message:'ok',entities:[string,...]}. |
| Errors | Shared 401/403/429; unexpected DB errors 500. |
| Evidence | `src/endpoints/billingReview/billingReview-router.js:50`. |

### GET /billing-review/earliest-unbilled-month/:accountID/:userID

| Item | Contract |
|---|---|
| Method | GET |
| Path | `/billing-review/earliest-unbilled-month/:accountID/:userID` |
| Inputs | No query/body. |
| Success | HTTP 200 {message:'ok',start:'YYYY-MM-01'}. When no eligible unbilled rows exist, returns first of current server-local month, not null. |
| Errors | Shared 401/403/429; unexpected failures 500. |
| Evidence | `src/endpoints/billingReview/billingReview-router.js:63`, `src/endpoints/billingReview/billingReview-service.js:554`. |

### GET /billing-review/pending/:accountID/:userID

| Item | Contract |
|---|---|
| Method | GET |
| Path | `/billing-review/pending/:accountID/:userID` |
| Pagination | Optional page default 1; limit default 50. Use positive decimal integers. The maximum limit is 500. An empty string uses the default. |
| Filters | Optional hold_reason, timesheet_name, date_start/date_end, entity_contains/entity_equals, employee_contains, tracker_contains, notes_contains, ai_conf_min, customerId, employeeUserId, workDescId. hold_reason=not_processed selects rows with no stored hold reason. Empty values omit the filter. Supply each filter once. IDs are positive 32-bit integers, confidence is between 0 and 1 inclusive, and dates must be valid YYYY-MM-DD dates in chronological order. |
| Sorting | sortField: date, entity, customer, work_description, hold_reason, hours, employee, timesheet_name, ai_confidence, created_at. Unknown defaults created_at. sortDirection exactly 'asc', otherwise desc. |
| Success | HTTP 200 {message:'ok',entries,total,page,limit}. Entries and total cover every unprocessed, nondeleted row. Each entry contains stored tracker fields and joined suggestion/customer/work-description fields; hold_reason is never null (a missing reason reads 'not_processed'). |
| Errors | HTTP 400 with a message for invalid pagination or filters. Unexpected database failures return a generic HTTP 500 message. Shared errors also apply. |
| Evidence | `src/endpoints/billingReview/billingReview-router.js:93`, `src/endpoints/billingReview/billingReview-service.js:35`. |

### PUT /billing-review/:entryID/:accountID/:userID

| Item | Contract |
|---|---|
| Method | PUT |
| Path | `/billing-review/:entryID/:accountID/:userID` |
| Inputs | entryID Number-converted path value. Body is the held-entry edits object, fields below. |
| Success | HTTP 200 {message:'ok',transaction:<created customer_transactions row>}. |
| Errors | Shared errors; 404 NOT_FOUND for absent/deleted/already-processed entry or losing its atomic claim; 400 MISSING_FIELD/INVALID_FIELD for missing fields, wrong-account references, job/customer mismatch, invalid duration/rate; other failures 500. Error body {message,code?,field?}. |
| Evidence | `src/endpoints/billingReview/billingReview-router.js:118`, `src/endpoints/billingReview/billingReview-service.js:247`. |

| Held-apply field | Validation/default |
|---|---|
| customer_id | Required nonblank; customer must exist in this account. |
| customer_job_id | Required nonblank; same account and selected customer. |
| general_work_description_id | Required nonblank; account-owned work description. |
| logged_for_user_id | Required nonblank; account-owned employee, supplies default billing_rate. |
| transaction_date | Required nonblank; no further calendar/format validation in this service. Database conversion may fail. |
| duration_minutes | Optional, defaults to stored entry.duration; finite >0 and must produce positive rounded quantity. |
| unit_cost | Optional, defaults to employee.billing_rate then 0; finite >=0; trimmed raw representation must be digits with at most 2 decimal places. No explicit maximum here. |
| is_transaction_billable | Optional default true; false only for false/'false'/0/'0'; forcibly false for internal customers or stored non-work entries. |
| transaction_type | Optional, trimmed case-insensitive Time/Charge; unknown or missing defaults Time. |
| note, detailed_work_description | Optional, defaults ''; no explicit length/type checks here. |
| total_transaction, quantity, invoice/retainer links | Client total/quantity do not set pricing; computed from duration/rate. New invoice and retainer links are forced NULL. |
| Evidence | `src/endpoints/billingReview/billingReview-service.js:9`, `src/endpoints/billingReview/billingReview-service.js:261`, `src/endpoints/billingReview/billingReview-service.js:289`, `src/endpoints/billingReview/billingReview-service.js:337`. |

### GET /billing-review/weekly/:accountID/:userID

| Item | Contract |
|---|---|
| Method | GET |
| Path | `/billing-review/weekly/:accountID/:userID` |
| Required | Valid YYYY-MM-DD calendar dates for start and end, with start on or before end. |
| Optional filters | customerId, employeeUserId and workDescId take positive 32-bit integers. jobContains, trackerContains, noteContains, entityContains and entityEquals take text. aiConfMin ranges from 0 to 1 inclusive. billableOnly, unbilledOnly and aiOnly accept 'true' or 'false'. Supply each filter once. Empty values omit the filter. |
| Pagination | Positive decimal integers. The defaults are page 1 and limit 200. The maximum limit is 500. An empty string uses the default. |
| Sorting | transaction_date (default), customer, entity, job, work_description, employee, hours, total, billable, ai_confidence, timesheet_name. Direction exactly 'asc', else desc. |
| Success | HTTP 200 {message:'ok',transactions,totalSum,pageSum,totalCount,page,limit}. |
| Errors | HTTP 400 with a message for missing dates, invalid dates, filters or pagination. Unexpected database failures return a generic HTTP 500 message. Shared errors also apply. |
| Evidence | `src/endpoints/billingReview/billingReview-router.js:143`, `src/endpoints/billingReview/billingReview-service.js:210`. |

### GET /billing-review/pre-invoice/:accountID/:userID

| Item | Contract |
|---|---|
| Method | GET |
| Path | `/billing-review/pre-invoice/:accountID/:userID` |
| Inputs | Required customerId is a positive 32-bit integer. Required start and end are valid YYYY-MM-DD dates with start on or before end. |
| Success | HTTP 200 {message:'ok',...consolidatedList,anomaly}. List uses first page/default limit 200. anomaly may be null. |
| Errors | HTTP 400 with a message for missing or invalid inputs. Unexpected database failures return a generic HTTP 500 message. A customer outside the account returns no transactions. Shared errors also apply. |
| Evidence | `src/endpoints/billingReview/billingReview-router.js:188`. |

### GET /billing-review/reprocess-count/:accountID/:userID

| Item | Contract |
|---|---|
| Method | GET |
| Path | `/billing-review/reprocess-count/:accountID/:userID` |
| Inputs | Optional mode = unprocessed (default), errored, all_held (every queue row, including not_processed). |
| Success | HTTP 200 {message:'ok',mode,count,eligible}. Count is the size of a **maximum 2,000** ID selection, not a full uncapped count. eligible is the feature-flag decision. |
| Errors | Shared errors; 400 BAD_MODE; 500 other failures. |
| Evidence | `src/endpoints/billingReview/billingReview-router.js:212`. |

### POST /billing-review/reprocess/:accountID/:userID

| Item | Contract |
|---|---|
| Method | POST |
| Path | `/billing-review/reprocess/:accountID/:userID` |
| Body | Optional mode above; batch_size Number-converted, default 500, capped at 2,000 in selection. Negative/fractional values are not explicitly rejected. Optional ids array maps Number and retains finite values, without integer validation/deduplication/explicit size cap. |
| Precedence | Nonempty converted ids bypass mode selection/validation. Otherwise select by mode. |
| Success | HTTP 202 {message,queued,mode:'explicit_ids' or selected mode}; background setImmediate processing. If no IDs, HTTP 200 {message,queued:0,mode}. No durable job ID or poll API. |
| Errors | Shared errors; 503 {message,code:'flag_off'} when disabled; 400 code bad_mode for invalid selection mode; 500 selection/queue errors. Later background errors cannot change the already-sent response. |
| Evidence | `src/endpoints/billingReview/billingReview-router.js:235`, `src/endpoints/timesheets/auto-ingest-runner.js:69`. |

### POST /billing-review/reprocess-with-overrides/:entryID/:accountID/:userID

| Item | Contract |
|---|---|
| Method | POST |
| Path | `/billing-review/reprocess-with-overrides/:entryID/:accountID/:userID` |
| Body | Optional overrides object, default {}. Supplies customer_id, customer_job_id, general_work_description_id, logged_for_user_id, transaction_date and duration_minutes hints to the ingestion orchestrator. The route does not validate their types/limits. |
| Success | HTTP 200 {message:'ok',decision,reason,suggestionError?,errorMessage?,autoInserted,held,transactionId?}. Decisions pass through auto_insert/hold/skip; no-result fallback is unknown/no_result_returned. |
| Errors | Shared errors; 503 flag_off; 404 NOT_FOUND for missing/deleted entry; 409 ENTRY_ALREADY_APPLIED for a live linked transaction (includes transactionId); coded MISSING_FIELD/INVALID_FIELD/BAD_MODE map to 400; unexpected failures 500. Error decision is 'error'. |
| Evidence | `src/endpoints/billingReview/billingReview-router.js:280`, `src/endpoints/billingReview/billingReview-service.js:481`. |

### PUT /billing-review/transaction/:transactionID/:accountID/:userID

| Item | Contract |
|---|---|
| Method | PUT |
| Path | `/billing-review/transaction/:transactionID/:accountID/:userID` |
| Body | {updates:{...},confirmCustomerChange:false}. Nonobject/array updates become {}. Unknown fields ignored. confirmCustomerChange true only for true/'true'. |
| Success | HTTP 200 {message:'ok',updatedTransaction,sideEffects,diff}; no-op has [] effects and {} diff. |
| 404 | transaction_not_found, including malformed/nonpositive transaction IDs rejected before querying PostgreSQL (pass-1 scenario fix). |
| 400 | job_required_for_customer_change; invalid_field_value for invalid fields or foreign/mismatched references. |
| 409 | invoice_locked; date_outside_invoice_period; retainer_not_editable_here; customer_change_needs_confirm; edit_would_create_credit_balance; concurrent_edit. Triggers detailed below. |
| Other errors | Shared errors; unexpected 500. Responses include message/code where known, with unexpected server details sanitized. |
| Evidence | `src/endpoints/billingReview/billingReview-router.js:12`, `src/endpoints/billingReview/billingReview-router.js:312`, `src/endpoints/billingReview/cascadeEdit.js:790`. |

| Editable field | Rules |
|---|---|
| customer_id, general_work_description_id | Positive integer, nonblank; changed references validated in account. |
| customer_job_id | Positive integer or normalized null; a changed job cannot be null, and must belong to selected customer/account. Legacy unchanged null is tolerated. |
| transaction_date | Date or parseable input normalized to YYYY-MM-DD and checked as a real date. ISO prefixes are used. Billed changed dates must stay in the invoice's inclusive start/end period unless moving customer. |
| quantity, unit_cost, total_transaction | Finite numbers 0..99,999,999.99. Explicit Time quantity corrections accept four decimal places. Charge quantity corrections, unit costs and totals round to two decimals. Submitting an existing quantity preserves its precision. Blank values fail. |
| is_transaction_billable | true/false, 1/0, or trimmed case-insensitive true/false/t/f/1/0. |
| note, detailed_work_description | Text or null; objects rejected. Null and empty text compare unchanged. |
| Disallowed | Any presence of retainer_id is refused with 409, even unchanged. Employee, transaction type, creator and invoice ID are not editable fields. |
| Evidence | `src/endpoints/billingReview/cascadeEdit.js:6`, `src/endpoints/billingReview/cascadeEdit.js:116`, `src/endpoints/billingReview/cascadeEdit.js:186`, `src/endpoints/billingReview/cascadeEdit.js:456`, `src/endpoints/billingReview/cascadeEdit.js:795`. |

## 4. Data model

| Table | Reads/writes |
|---|---|
| timesheet_entries | account/entry, date, duration, entity/employee/tracker/notes/category, deleted/processed flags, hold_reason, matched_user_id, suggested_customer_id, ai_attempted_at and stored payload. Held apply claims it; rerun resets processing metadata. |
| ai_time_tracker_transaction_suggestions | Entry suggestion/status, confidence, suggested work/customer and ai_payload. Held apply marks applied; rerun pipeline may replace/update suggestion data. |
| customer_transactions | Full row/amounts, account/customer/job/work-description/employee/invoice/retainer IDs, billable flag and notes. |
| customers, customer_jobs, customer_job_types, customer_general_work_descriptions, users | Ownership checks, labels, employee billing_rate and job totals. |
| customer_invoices | Root/current snapshot and paid/absorbed status; delta snapshot + parent totals/remaining when a billed monetary contribution changes. |
| ai_category_training_examples | One preferred provenance row per transaction for list joins; best-effort new examples on creation/work-description edits. |
| ai_reviewer_corrections | Changed-field feedback, original/final values and sanitized original notes on cascade edits. |
| time_tracker_staff, notifications | Async batch rerun notification recipients/results. |
| Evidence | `src/endpoints/billingReview/billingReview-service.js:29`, `src/endpoints/billingReview/billingReview-service.js:120`, `src/endpoints/billingReview/cascadeEdit.js:707`, `src/endpoints/timesheets/auto-ingest-runner.js:22`. |

Invoice delta notes are `[adjustment: transaction #<id> Δ<signed amount>]`. Existing absorption markers are read as locks. Normal negative payments/write-offs are not recalculated by transaction edits. Source: `src/endpoints/billingReview/cascadeEdit.js:386`.

## 5. Read logic

Pending entry rows return timesheet_entries.* (including its original ai_payload), suggested_general_work_description_id, suggested_job_category_id, suggested_job_type_id, ai_suggested_category, ai_confidence, ai_reason, ai_payload_suggestion, suggested_customer_display_name, suggested_customer_display and suggested_work_description. The suggestion payload is aliased so it cannot replace the held-entry payload. Source: `src/endpoints/billingReview/billingReview-service.js:84`.

Consolidated rows return customer_transactions.* plus customer_display_name, general_work_description, logged_for_user_display_name, invoice_number, is_invoice_paid_in_full, customer_job_description/parent_id, tracker_id/filename/entity/company_name/first_name/last_name/category/notes/duration_minutes/date/employee_name, ai_confidence, ai_reason, ai_status and ai_source. aiOnly filters the selected provenance row to ai_source='ai_auto_insert'. jobContains searches job-type description; noteContains matches detailed_work_description OR note; tracker/entity filters use the tracker row. Source: `src/endpoints/billingReview/billingReview-service.js:146`, `src/endpoints/billingReview/billingReview-service.js:181`.

Both list offsets are max(0,(Number(page)-1)×Number(limit)). Source: `src/endpoints/billingReview/billingReview-service.js:52`, `src/endpoints/billingReview/billingReview-service.js:144`.

Cascade sideEffects can include invoice_recalculated or old_invoice_recalculated_after_customer_change (mode='delta', root/snapshot IDs, invoice number, delta, charges/due/latest/parent remaining and paid flag), transaction_unlinked_from_invoice, old_job_recalculated/new_job_recalculated, reviewer_corrections_written and training_example_written. diff records only changed fields with old/new values. Source: `src/endpoints/billingReview/cascadeEdit.js:428`, `src/endpoints/billingReview/cascadeEdit.js:681`.

<a id="unprocessed-queue"></a>Pending rows are all account-scoped timesheet_entries where processed=false and deleted=false, with or without a hold reason. A row with hold_reason NULL is returned and grouped under the key **not_processed** (label "Not processed yet"). That key is derived when read and never stored. Such rows come from uploads while AI is off, uploads whose AI pass has not run or finished (they can appear briefly while it runs), a resolved business assignment, and a synchronous rerun that reset the row but did not finish. Left joins add AI suggestion, suggested customer and work-description labels. Filters use exact hold/timesheet/entity equality where requested (not_processed means IS NULL), inclusive dates, ILIKE contains fields, suggested customer, matched employee, suggested work description and confidence >= minimum. Count uses the same joins/filters. Sorting by hold_reason uses the derived key. Sorting has no secondary tie-break. Source: `src/endpoints/billingReview/billingReview-service.js:35`.

GET `/billing-review/held-groups/:accountID/:userID` covers the same rows (within the selected business, if any). Each group carries holdReason and its label; the not_processed group is labelled "Not processed yet", counts its rows, minutes and amount estimate (0 for rows with no matched employee), and always suggests assign_client ("Review individually"), so no bulk action applies to it. Source: `src/endpoints/billingReview/held-groups.js:31`, [grouped review contract](../decisions/2026-11-28-judge-and-bulk-review.md).

Consolidated reads account-scoped customer_transactions with inclusive transaction_date start/end. It inner joins customer, left joins work description, employee, invoice, job/type, and one LATERAL training example. Recurring charges have no work description (or employee); they are listed and totalled, with general_work_description "Recurring charge" (also used when sorting by work description) and general_work_description_id null. A workDescId filter excludes them. That example prefers a nonnull timesheet_entry_id, then created_at DESC and training_id DESC. Tracker/suggestion joins then supply provenance without multiplying transaction rows. Filters operate on the joined fields; unbilledOnly means invoice ID NULL. Count and sum use the full filtered set; pageSum uses returned rows. Source: `src/endpoints/billingReview/billingReview-service.js:27`, `src/endpoints/billingReview/billingReview-service.js:130`.

Distinct entities selects distinct nondeleted account entry.entity, excludes null/empty and sorts ascending. Earliest-unbilled-month uses MIN(transaction_date) for invoice ID NULL and date <= server-local today, regardless of billable flag; future work cannot move the default start forward. Source: `src/endpoints/billingReview/billingReview-service.js:440`, `src/endpoints/billingReview/billingReview-service.js:554`.

Reprocess selection always requires unprocessed/nondeleted account entries, ordered created_at ASC. unprocessed means ai_attempted_at NULL; errored means hold_reason='bedrock_error'; all_held adds no further condition, so it covers the whole queue, including rows with no hold reason. A not_processed row that AI attempted earlier is reached by all_held or explicit ids, not by unprocessed. LIMIT is min(requested/default,2000). Source: `src/endpoints/billingReview/billingReview-service.js:408`.

## 6. Calculations

### Per-job billability

Manual Time and Charge saves, held-entry apply and tracker auto-posting apply the selected job's `is_billable` setting. If the job blocks a requested billable line, the result includes `billableBlockedBy` with `{ kind: "job", id: <linked job ID>, label: "Job: <job description> is not billable" }`. Tracker source evidence stores the kind and ID. Admin and Super Admin can use the existing `billableOverrideReason` for an individual line.

Editing an existing unbilled line in Time or Charge entry re-applies the billability rules on save. If the job has since become non-billable, the edit makes the line non-billable unless an admin supplies a valid override reason.

Before anyone edits the line, the admin re-check preview lists it with the job reason. Pre-bill and the account explainer flag it as `unbilled_not_billable_type`. For lines already on an issued statement, `billed_not_billable_type` considers business and tracker rules and excludes the job's current flag. See the [job mutation and count fields](../work/jobs.md#per-job-billability).

### Held apply

Held apply resolves the tracker business and computes the price from the reviewed minutes and rate. Seven minutes at $137.50/hour yields 0.1667 hours and $22.92 with a five-minute increment, or 0.2 hours and $27.50 with the default six. A client-supplied total is ignored. See [business time increments](../platform/timesheets-and-ingestion.md#business-time-increments-and-retainer-funding).

Internal-customer resolution and the stored non-work classification force billable=false even if the reviewer asks for true. Internal resolution considers configured IDs, canonical account/customer identity and qualifying staff/entity associations. Source: `src/endpoints/billingReview/billingReview-service.js:308`, `src/endpoints/timesheets/internal-customers.js:28`.

### Consolidated totals and anomaly

totalSum and pageSum add stored total_transaction, rounded to cents. They include nonbillable amounts unless billableOnly filters them out. Source: `src/endpoints/billingReview/billingReview-service.js:227`.

Anomaly comparison uses D=end-start milliseconds, without an extra inclusive day. Invalid/nonpositive D returns null. Current sum includes both endpoints; history is [start-6D,start), divided by 6. All transaction totals count, not just billable/unbilled. Average <=0 gives no_history; otherwise current/average >2 or <0.5 flags an anomaly. Exact thresholds are normal. Example: current $1,200, history $3,000 over six periods => average $500, ratio 2.4, high. Source: `src/endpoints/billingReview/billingReview-service.js:405`.

### Billed transaction delta

Normalize fields before deciding whether anything changed. If quantity/rate changes while supplied total is absent or unchanged from old total, recompute total=round2(quantity×unit_cost). An explicitly changed total wins, even if different from quantity×rate. Source: `src/endpoints/billingReview/cascadeEdit.js:549`.

Old contribution = old total if billable, else 0. New contribution = new total if billable, else 0; a customer move contributes 0 to the old invoice. Delta = new contribution - old contribution. A nonbillable amount edit has delta 0. Source: `src/endpoints/billingReview/cascadeEdit.js:549`.

For an **unissued** chain only, delta +$20 on a $100 charge with current invoice remaining $60: increase parent total_charges/total_amount_due by $20, create a latest adjustment snapshot with remaining $80, and add $20 to the parent's existing remaining mirror. The code preserves any preexisting parent/latest drift; it does not rebuild balances from payments. Source: `src/endpoints/billingReview/cascadeEdit.js:386`.

## 7. Create, edit and delete

### Apply a held entry

The service checks account-owned customer/job/work-description/employee and pricing, then starts one transaction. It atomically updates the entry WHERE unprocessed/nondeleted, sets processed=true, clears hold_reason, saves matched employee/suggested customer and requires a claimed row. The shared transaction creator takes the customer ledger FOR NO KEY UPDATE, rechecks job ownership, updates job-family history, inserts an unbilled transaction and best-effort training example. It receives retainer=NULL, so no draw/payment is generated here. The suggestion becomes applied within the same transaction. Any core failure rolls back the entry claim and transaction together. Sources: `src/endpoints/billingReview/billingReview-service.js:318`, `src/endpoints/transactions/sharedTransactionFunctions.js:543`, `src/endpoints/transactions/sharedTransactionFunctions.js:586`.

The service lookup does not require hold_reason nonnull, only unprocessed/nondeleted, so not_processed rows apply the same way, including while AI is off. Create job and post still requires a stored hold reason and refuses a not_processed row (409). No invoice, PDF, S3 object or direct notification is created by manual apply. Source: `src/endpoints/billingReview/billingReview-service.js:269`.

### Cascade edit

An unlocked preview identifies changes and required customer locks; no-ops return immediately. Original detailed notes are sanitized through Comprehend before locks, with failure becoming null. The authoritative plan is recomputed after ascending customer ledger locks and a transaction FOR UPDATE reread. If customer/invoice ownership changed and extra ledger locks are needed, retry with the expanded lock set, at most three attempts; then 409 concurrent_edit. Source: `src/endpoints/billingReview/cascadeEdit.js:489`, `src/endpoints/billingReview/cascadeEdit.js:790`.

For financial deltas, the chain root and latest snapshot are locked FOR UPDATE. Refuse when the chain is missing, paid in either root/latest, absorbed by notes, or has a newer parent. Refuse a reduction making latest remaining negative. Zero is allowed and marks parent/latest paid with server-local current date. A changed billed date outside inclusive start/end is refused; unchanged historical dates are not revalidated. Nonfinancial edits may proceed on paid/absorbed invoices. Sources: `src/endpoints/billingReview/cascadeEdit.js:297`, `src/endpoints/billingReview/cascadeEdit.js:341`, `src/endpoints/billingReview/cascadeEdit.js:441`.

A customer move requires explicit confirmCustomerChange and a job for the target customer. For billed rows it removes the old contribution and clears customer_invoice_id so the target customer receives unbilled work. A retainer-funded row cannot change customer, total or billable flag here; any explicit retainer_id field is rejected. Sources: `src/endpoints/billingReview/cascadeEdit.js:456`, `src/endpoints/billingReview/cascadeEdit.js:549`, `src/endpoints/billingReview/cascadeEdit.js:641`.

Pass-1 scenario correction: customer moves and billable toggles apply the shared internal/nonbillable-customer policy under the customer ledger locks, before computing invoice deltas. A request to make such work billable stays false, and moving billable work to an internal/nonbillable customer makes it nonbillable. Ordinary note edits do not silently repair historical financial flags. Regression: `scenario-lifecycle-06-cascade.integration.spec.js` C08.

Pass-1 ID validation: a malformed, nonpositive or unsafe transaction ID returns HTTP404 with `transaction_not_found` before querying PostgreSQL. It must not turn a careless URL into a database conversion error. The scenario refusal suite covers malformed, absent and foreign identities.

For an unissued chain, a nonzero delta copies the latest invoice snapshot, removes ID/created_at, sets parent=root, timestamp=clock_timestamp(), authenticated actor, adjustment note and revised financial amounts. It updates the parent's mirror; earlier snapshots and payment/write-off/retainer totals stay unchanged. Saved invoice_file_location is copied, **not regenerated**, so PDFs remain the original artifacts. Source: `src/endpoints/billingReview/cascadeEdit.js:386`.

Changed customer/job/total triggers _recomputeJobTotal. That helper uses the shared family-history creator to sum every version after the transaction save, with delta zero, and always appends one snapshot using current family metadata. Billing Review edits keep that behavior; only create paths skip identical versions ([no identical version rows](../work/jobs.md#no-identical-version-rows-2026-11-28)). Same-family moves recompute once; cross-family moves recompute both families ([F9](../_review/findings.md#f9), fixed). Source: `src/endpoints/billingReview/cascadeEdit.js:281`.

Feedback writes use savepoints: ai_reviewer_corrections for changed fields and a reviewer_edit category training example when work description changes. Failure rolls back only that feedback savepoint. If original notes changed after preview, stale sanitized text is not reused. No notification, PDF or S3 update occurs. Source: `src/endpoints/billingReview/cascadeEdit.js:681`.

### Rerun side effects

Batch rerun schedules processEntries after returning. The pipeline can write suggestions/held reasons, AI attempt and usage data, transactions/job history and training data. It then sends in-app notifications to the initiating user plus active time_tracker_staff users whose account/user remain active. Type is new_customer_needs_addition, rows_held_for_review or tracker_upload_processed; payload includes autoInserted/held/cost. Notification failures are logged without undoing processing. Source: `src/endpoints/timesheets/auto-ingest-runner.js:22`, `src/endpoints/timesheets/auto-ingest-runner.js:69`.

Synchronous override rerun first locks the tracker entry FOR UPDATE and refuses deleted/missing rows or any live transaction found through training provenance. It resets processed=false, hold_reason=NULL, ai_attempted_at=NULL while keeping previous matched/suggested identities, commits, then invokes processEntries with overrides. Reset and AI processing are not one long transaction. Concurrent processing returns skip with the linked transaction when available. This path calls the orchestrator directly, not the batch notification runner. Source: `src/endpoints/billingReview/billingReview-service.js:481`.

There is no delete route in Billing Review. Detailed AI matching/prompt decisions outside this financial review boundary are implemented in `src/endpoints/timesheets/auto-ingest-orchestrator.js`; model output for a future rerun is **not determined from the code**.

## 8. Invariants and tests

| Existing spec | Assertions |
|---|---|
| test/endpoints/billingReview/billingReview-service.spec.js | Held apply validation, pricing, billability, account references and atomic application; the pending queue including not_processed rows; recurring charges in the consolidated list. |
| test/endpoints/billingReview/grouped-review.spec.js | Hold grouping (including not_processed), bulk action selection, replay and access. |
| test/endpoints/billingReview/billingReview-router.spec.js | Status mapping, pagination, authenticated actor and rerun contracts. |
| test/endpoints/billingReview/listEntriesForReprocess.spec.js | Mode selection (all_held includes rows with no hold reason) and rejection. |
| test/endpoints/billingReview/cascadeEdit.spec.js | Normalization, editable fields, validation and calculation helpers. |
| test/endpoints/billingReview/cascadeEdit.flow.spec.js | No-op/nonfinancial edits; paid/absorbed guards; billable deltas; customer moves; retainer restrictions; feedback failures and locks. |
| test/integration/coverage-billing-review.integration.spec.js | HTTP reads, date/paging validation and account/role scope. |
| test/integration/cascade-edit-recompute.integration.spec.js | Financial edits keep engine, audit and AR aligned; snapshot/delta behavior. |
| test/integration/billing-regression.integration.spec.js | Ingestion pricing and billed-charge regression behavior. |

The original review inspected tests; executed F9/F10 regressions and final local checks are in the [F8–F22 log](../_review/fixes-F8-F22.md). Their fixtures do not establish that historical production job families have been corrected.

## 9. Known limitations and open decisions

Recurring charges are listed under Processed & Not Billed but cannot be changed through the cascade edit: a blank work description is refused (400), and the database refuses other changes to a recurring charge (409). Use the recurring charge edit or skip actions. Pre-invoice returns only its first 200 rows even though totalSum covers all rows. Cascade edits do not re-round time in six-minute increments or regenerate issued PDFs. [F9](../_review/findings.md#f9) records the fixed family-total defect and its regression. Sources: `src/endpoints/billingReview/billingReview-router.js:180`, `src/endpoints/billingReview/billingReview-router.js:196`, `src/endpoints/billingReview/cascadeEdit.js:281`.

The report identifies 151 stale job families, broken/missing job links, stale WIP and internal customers that must remain nonbillable. Closed-period adjustment policy is still open. Rollout includes INTERNAL_CUSTOMER_IDS and the reviewed migration/backend/frontend order. Live resolution is **not determined from the code**. Sources: `scripts/review-2026-09/FINAL_REPORT.md:51`, `scripts/review-2026-09/FINAL_REPORT.md:54`, `scripts/review-2026-09/FINAL_REPORT.md:61`, `scripts/review-2026-09/FINAL_REPORT.md:67`.

Coverage: **10 owned endpoint contracts**. See the [endpoint index](../README.md#endpoint-index) and [consolidated findings](../_review/findings.md).


## Owner run 2 — retainers and duplicate review

Sent locks remain unchanged. Duplicate work removal goes through the ordinary guarded transaction deletion core; it is not a Billing Review bypass. An earlier funded work correction cannot rewrite an immutable retainer-event snapshot. Use a new retainer adjustment for availability corrections; issued work itself remains frozen.

## Owner run 3

Held review prices raw duration using the same business increment as manual entry and ingestion, and carries session actor/reason inside its transaction. Transaction quantity/rate correction uses shared cent multiplication; explicit total overrides remain supported only on unissued records. Actual tracker hours shown next to billed quantities are not repriced. See the [owner decisions](../decisions/2026-09-24-owner-decisions.md) and [combined scenario](../scenarios/16-owner-combined.md).


## Owner decision 6 — hard Audit Record

Migration026 captures changes to this feature's audited customer/financial records through database triggers, including indirect writes, imports and deletes, with session actor/name, source, reason, request correlation and field-level before/after evidence. Rollbacks leave no events. The client profile **Audit Record** tab (Admin/Super Admin only) is separate from AI Audit and provides deterministic rolling balances, history, verified immutable PDF creation and exact reopening. See [the audit ledger contract](../platform/audit-ledger.md) for table coverage, API errors, historical reconstruction and integrity limits. Draft invoices remain editable and write nothing to the ledger; **finalize means sent and locked**. Existing narrow exception and retainer/duplicate rules remain in force.

## H1 business scope (2026-09-26)

Business assignment is a prerequisite to automatic posting. Unknown/ambiguous/inactive tracker text appears in the admin business-assignment queue at `/work/review/entities`; resolution needs an active choice, source hash and reason. It preserves raw tracker text and returns the line to existing billing review. Already processed/deleted sources and stale/double resolutions refuse without writes.

[Business entity contracts and rules](../platform/billing-entities.md) and [H1 results](../decisions/2026-09-26-run-H1-results.md) supersede earlier account-wide scope descriptions.

## H9 loading update

Needs review/consolidated client filters and inline edits use the shared customer picker. Review dialogs hydrate only the suggested/selected client and its scoped jobs; they do not depend on initialBlob accountJobsList. The per-client job response is bounded, with type-ahead on entry/edit choices.

See [bounded loading and save responses](../platform/performance.md) for the current wire contract and [H9 results](../decisions/2026-09-26-run-H9-results.md) for full regression evidence. These details supersede older full-list/grid response descriptions in this guide. Committed refresh warnings still mean saved: reload, do not resubmit.

The H9 review form waits until suggested client/jobs finish loading before its one-time default population. Later lookup replies cannot silently leave the initial job unset or reset a form already being edited. Lookup failures are shown and the operator can choose references manually.

Inline processed-work review uses the shared client type-ahead in both directory modes. The selected client identity also seeds inline job creation. Job choices use the transaction business; changing client clears the old job and search, requires a new job, and preserves entered work through lookup or save failures. The H9 browser oracle moves one $22.50 transaction between two fixture clients after proving refusal paths leave them unchanged. A selected historical client no longer depends on the directory containing every client.


## H8 presentation and help

When automated matching is unavailable, Work review tells staff to review entries manually or ask an administrator. Server feature-flag names remain in operational documentation instead of user-facing instructions. Eligibility and posting rules are unchanged.

## Business billing admin scripts

Preview either operation against a local copy. Supply the exact business name and an audit reason of 3–500 characters. Both commands write JSON to `--out` and print counts to stdout.

```sh
export DS2_ENV_FILE=.env.local DATABASE_NAME=ds2_local
node scripts/billing-rules/mark-business-work-nonbillable.js \
  --account 1 --business "Kimmel Financial Advisors" \
  --reason "Owner approved nonbillable advisory work" --out work-preview.json
node scripts/billing-rules/set-business-default-job-type.js \
  --account 1 --business "Kimmel Financial Advisors" \
  --reason "Route advisory tracker work to Advisory Services" --out default-preview.json
```

The first command selects unbilled, currently billable re-check candidates with the named tracker-business reason or the named effective business. Wrong-business job conflicts go to manual review. Apply re-checks each line under its customer ledger lock. The report lists transaction and customer IDs, the outcome of each line, and found and applied amounts by customer. A line error gives the command a nonzero exit status. Previously committed lines stay applied.

The second command reuses an active exact-name job type or creates one with the job form's blank rate and estimated time (both zero). It sets the default only when needed. Creation and assignment commit together. Override the defaults with `--job-type-name` and `--category-name`.

To apply, add `--apply --actor <userId>` with an active Admin or Super Admin from the account and use a separate report path. Applying with an env file named `.env.prod`, database `ds2_prod`, or account 1 on a shared database also requires `--i-am-applying-to-production`.
