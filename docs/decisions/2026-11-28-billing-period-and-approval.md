# Bill a set period, lock it for approval, flag late work (2026-11-28)

**Owner request (Jon, 2026-11-28; approved, "start working through all of this").**
- Today the billing person finalizes every bill in one day to "lock" the amounts, then waits for approval.
- When approval takes a week or two, the amounts change, and clients get billed for everything up to the current day instead of the chosen period.
- A one-off bill for a single client is also needed.
- Gaps must never leave work unbilled. For example, billing June 1–30 and then July 15–30 must not strand July 1–14.

Trello #41.

## Rules
1. **A "work through" date per statement.**
   - Create invoices takes `workThroughDate` (YYYY-MM-DD). It must be on or before today's billing date (`billingDateToday()`, America/Phoenix).
   - Default: the last day of the previous month.
   - The statement stores it in the existing column `customer_invoices.end_date`.
   - `start_date` becomes the day after the client's previous statement `end_date` (for display only), or stays as it is today when there is no previous statement.
2. **No start date for selecting work.**
   - A statement includes every unbilled line (`customer_invoice_id IS NULL`) with `transaction_date <= workThroughDate`.
   - Recurring occurrences are included when `period_end <= workThroughDate`.
   - Today's engine uses `billingDate` as the cutoff (`invoice-service.getTransactionsByCustomerID`); replace that cutoff with `workThroughDate` everywhere the engine selects work. That covers eligibility, preview, finalize, CSV and the fingerprint inputs.
   - Payments, write-offs and credits keep their existing gates; money received after the through date still applies.
   - Lines dated after the through date stay unbilled for the next statement.
3. **Late work.**
   - A late line is an unbilled billable line whose `transaction_date` is on or before the client's latest issued statement `end_date` (same business).
   - Create invoices shows, per client: `lastWorkThrough`, `lateCount`, `lateAmount`, `lateOldestDate`, and `lateAlert` (true when the oldest late line is more than 60 days before the billing date).
   - The statement PDF lists late lines under "Late entries (dated before the previous statement)" with their original dates.
   - Late lines are included by default. An admin can write them off with the existing write-off flow.
4. **Lock for approval (statement drafts).**
   - **New table `statement_drafts`**, in migration 053: pure schema, idempotent, audited with `ds2_capture_audit('draft_id')` plus no-truncate, same-account checks.
     - Columns:
       - `draft_id serial PK`, `account_id`, `billing_entity_id`, `customer_id`;
       - `work_through_date date NOT NULL`;
       - `transaction_ids int[] NOT NULL`, `occurrence_ids int[] NOT NULL DEFAULT '{}'`;
       - `ledger_fingerprint text NOT NULL`, the same per-customer fingerprint finalize uses (`readBillingSnapshot` / `dataInsertionOrchestrator`);
       - `totals jsonb NOT NULL`;
       - `status text NOT NULL CHECK (status IN ('prepared','approved','sent','discarded'))`;
       - `prepared_by_user_id`, `prepared_at`, `approved_by_user_id`, `approved_at`, `sent_invoice_id`, `discarded_reason`, `updated_at`.
     - Partial unique index: one open draft (`prepared` or `approved`) per (account, business, customer).
   - **`POST /invoices/drafts/:accountID/:userID`** (Manager and up)
     - Body `{ entityId, workThroughDate, customerIds:[...] }`.
     - Computes exactly what finalize would issue now, without writing any statement, and stores one draft per customer: the frozen line ids, fingerprint and totals.
     - Returns the drafts. The PDF for approval is generated on request with a "DRAFT, not sent" banner (`GET /invoices/drafts/:draftId/pdf/...`).
     - Refuses (409, nothing written) for a client that already has an open draft, or nothing to bill.
   - **`GET /invoices/drafts/:accountID/:userID?entityId=`** (Manager and up; added 2026-11-28 night)
     - Lists the business's open drafts (prepared or approved), oldest first: `{ drafts: [{ draftId, customerId, entityId, status, workThroughDate, total, invoiceId, preparedAt, approvedAt }] }`.
     - Shows every draft waiting for approval, even when the client is no longer in the Create invoices list. 400 without `entityId`.
   - **`POST /invoices/drafts/:draftId/approve/:accountID/:userID`** (Admin)
     - Marks it approved and records the approver.
     - Approve and discard answer 200 with the draft summary, whose `status` is the draft state. Only send's numeric batch `status` (200, or 409 when nothing was sent) sets the HTTP status.
     - Approval is optional: sending works from `prepared` or `approved`.
   - **`POST /invoices/drafts/send/:accountID/:userID`** (Manager and up, Idempotency-Key)
     - Body `{ draftIds:[...] }`.
     - Finalizes each draft through the existing finalize path, restricted to the frozen line ids and occurrence ids, with the draft's `workThroughDate`.
     - Under the finalize locks, it refuses that draft (409, nothing written for it) if any frozen line was edited, deleted or already billed, or if the customer's ledger fingerprint changed. The response lists what changed, per line or category, so the user can re-prepare.
     - Lines entered after the draft are left unbilled.
     - On success: `status = 'sent'`, `sent_invoice_id` set.
   - **`POST /invoices/drafts/:draftId/discard/:accountID/:userID`** (Manager and up)
     - Requires a reason. Releases the lock.
   - **While a client has an open draft,** ordinary finalize or CSV for that client and business refuses with 409 "This client has a statement waiting for approval. Send or discard it first." Preview still works.
5. **One-off bills.** The same flow works for a single client at any time. The existing same-day guard still applies.

## Constraints
- **Finalize semantics:** do not change locks, numbering, PDFs or the three-view agreement. Create invoices, Account audit and AR must still agree (`scripts/drift-check.js`).
- **Tests:**
  - Existing tests must pass, with `workThroughDate` defaulting to today's billing date where a test relies on the old behavior. The API default is the end of last month, so every existing caller that omits it must keep today's behavior on its existing routes: the default applies only when the UI sends no value. **Decision: the API keeps `billingDate` as the default when `workThroughDate` is absent; the UI sends end-of-last-month as its default.**
  - New unit tests for: date validation; the cutoff (a line dated after the through date is excluded and appears next time); the gap scenario (June 1–30 billed, then a through date of July 30 picks up July 1–14 too); late-line counts; a draft freezing lines (new line after the draft is not sent); send refusing on an edited line or a changed payment; the one-open-draft rule; finalize refusing while a draft is open.
- **Data:** dummy data only, no AI calls.
- **Size:** keep save responses and list payloads small.
