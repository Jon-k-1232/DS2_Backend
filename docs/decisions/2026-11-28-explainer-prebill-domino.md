# Explain every number: account explainer, pre-bill check, domino guard (Phase 3b), 2026-11-28

**Goal (Jon):**
- Make it easy for the billing person to audit a client file.
- See whether an amount is off, why, what happened, and how to fix it, with a suggested action.
- Stop a domino effect of bad data that makes billing "squirrely".

Trello #43. This builds on Phases 1, 2 and 3a.

## 1. Account explainer (deterministic; no AI needed)
**`GET /account-audit/explain/:customerID/:accountID/:userID?entityId=`** (Manager and up), read-only, one repeatable-read snapshot. It returns:

- **`timeline`:** one entry per issued statement, oldest first:
  - `{ invoiceId, number, date, workThrough, carriedIn, newCharges: { lines, hours, amount, late: { lines, amount } }, payments: [{ receiptId|paymentId, date, amount }], writeOffs: [{ id, date, amount }], credits: [{ id, amount }], balanceAfter }`;
  - plus a final "now" entry: unbilled work, held credit, current balance (the same figure as Create invoices, Account audit and AR).
- **`issues`:** each one is
  - `{ code, severity: 'money'|'record'|'info', title, explanation (plain English, 1–3 sentences), amount, refs: [{ kind, id }], suggestedFix: { action, label, route } }`.
- **Codes:**
  - The existing audit discrepancy kinds, mapped to plain wording: `duplicate_same_day_parent_invoices`, `stale_rolled_forward_balance`, `writeoff_on_paid_invoice`, `invoice_remaining_drift`, `stale_parent_remaining`, `paid_flag_mismatch_*`, `writeoff_exceeds_invoice`, `unlinked_payments`, `unbilled_pre_bill_transactions`.
  - New:
    - `billed_not_billable_type`: an issued line whose work type, job type or category is not billable for its business under the current rules. Fix: credit memo.
    - `unbilled_not_billable_type`: an unbilled billable line the rules say is not billable. Fix: re-check, which sets it not billable.
    - `wrong_business_job`: a line on a job not allowed for its business. Fix: move to an allowed job (unbilled) or void and rebill (issued).
    - `wrong_year_job`: notes name a tax year that differs from the job's year. Fix: move to the right year's job, or create it.
    - `billday_writeoff_double_credit`: a write-off created on a statement day before that statement, and also counted on the next statement (legacy data). Fix: accountant review; suggest a credit memo reversal.
    - `mistagged_payment`: a payment posted to an older, absorbed statement chain (legacy). Fix: the documented repair script (accountant).
    - `late_work`: lines dated before the last statement's work-through date. Fix: include them on the next statement or write them off.
    - `truncated_legacy_lines`: an issued statement whose lines don't add up to its charges because of the old whole-hour rounding. Severity `record`. Fix: none needed for money; explains the gap.
- **`suggestedFix.route`:** an app route (for example the invoice corrections page, the Work review entry, or the client's work entries filtered to the line). Admin-only fixes say so.
- **Screen:** an "Explain this account" tab on the client profile (and a link from Account audit).
  - It shows the timeline as plain sentences ("May 7 statement: carried $400, new work $442.75 (6 lines), paid $0 → $842.75") and the issues as cards with the fix button.
  - Printable.

## 2. Pre-bill check on Create invoices
- **Flags per client.** Each `AccountsWithBalance` row gets `checks: { count, codes: [...] }` from the issue detectors that affect the next statement: `unbilled_not_billable_type`, `wrong_business_job` (unbilled), `wrong_year_job` (unbilled), `late_work`, an open draft, and `billday_writeoff_double_credit` (pending). It is computed set-based for all listed clients in one or two queries.
- **Grid.** A "Checks" chip on the row (for example "2 checks") opens the explainer's issues filtered to those codes.
- **Finalize, CSV and send drafts** show a confirm listing the flagged clients ("3 clients have checks; finalize anyway?"). The server does not block; this is a warning.

## 3. Domino guard
- **After every committed financial write** (work create/update/delete, payment or receipt, write-off, credit, finalize, corrections) for a client and business, queue an integrity check for that client. It runs in-process right after commit, debounced per client for 2 s, and never inside the request's transaction.
  - **Invariants:**
    1. Create invoices, Account audit and AR show the same outstanding (the per-client form of `scripts/drift-check.js`).
    2. No unbilled billable line sits on a job not allowed for its business.
    3. Every tracker-sourced transaction created after the branch keeps its `source_timesheet_entry_id`.
    4. Statements issued after this branch: lines plus write-offs equal charges.
  - **A failed check** inserts a row in a new table `client_integrity_flags`, in migration 054 (audited; columns `flag_id, account_id, billing_entity_id, customer_id, code, detail jsonb, detected_at, resolved_at, resolved_by_user_id, resolution_reason`, one open flag per client, business and code).
- **Blocking.** Create invoices refuses to finalize, CSV or send a draft for a client with an open flag: 409, "Integrity check failed: <code>. Open Explain this account to fix, or an admin can acknowledge with a reason."
  - Admins can acknowledge with `POST /account-audit/flags/:flagId/acknowledge` and a reason, which resolves the flag.
  - The flag re-opens if the next check fails again.
- **Nightly.** A scheduled check (behind `RUN_SCHEDULED_AUTOMATIONS`, off outside production) runs the per-client checks across the account. It creates flags and one admin notification summarizing new flags.

## Constraints
- Read-only explainer.
- Checks must not slow saves: async, debounced, bounded concurrency 1 per account.
- Dummy data only.
- No external AI. The existing optional audit narrative stays Bedrock-only, and must pass only the redacted, aggregate payload. Audit its `buildPrompt`, which today includes `result.customer`: strip names before sending.
- Tests:
  - unit tests per issue detector;
  - one integration path test: create the bad state with dummy data, see the issue, apply the fix, see it clear;
  - integration tests for the flag lifecycle and the finalize refusal.

## Built and checked (2026-11-28 night; not committed or deployed)

**What exists:**
- **Explainer:** `GET /account-audit/explain/...`.
- **Pre-bill checks** on the Create invoices list.
- **Domino guard** (migration 054, `client_integrity_flags`):
  - a check after each financial write, debounced 2 s and run after commit;
  - finalize, CSV and draft send refuse (409) while a flag is open;
  - an admin acknowledges with a reason;
  - a nightly sweep, behind `RUN_SCHEDULED_AUTOMATIONS`.
- Code: `src/endpoints/accountAudit/explain/*` and `integrity/*`. Four review-and-fix rounds.

**Production copy, 307 active clients** (read-only, scratch copy):
- **Explainer.** No errors; 260 ms median, about 400 ms at the 95th percentile. Its balance before held credit equals the Account audit balance for every client.
- **Guard.** 921 evaluations (client × business), no errors. **No client would be flagged when it is switched on**, so the release blocks no one's billing on day one.
- **Matches the earlier findings:**
  - "Unbilled work of a not-billable type": 131 clients, $25,327.75, exactly the re-check preview.
  - Wrong-year jobs and bill-day write-offs credited twice: close to the hand-counted production check.

**Severity rules set while checking:**
- A finding the audit itself grades `info` stays info: drift under $1, or fully covered by unbilled write-off credit.
- A drift partly covered by write-off credit shows only the uncovered amount.
- Under the rolling-balance model, a mismatch on an **older, rolled-forward statement** is history (`record`), not money. Only the newest statement chain is the client's debt.
  - Production copy: 12 drift findings on newest statements ($7,554) remain money; 106 on older statements ($113,972) are history.

**Fixed on the branch along the way:** the statement gate (`invoiceService.applyLastBillGate`) bound a whole marker object as a timestamp when the newest same-day statement had no creation time, and Create invoices failed. It now uses the statement-date gate, the same as Account audit's `makeStatementGate`. Production has no such rows today.

**Still to build:** the explainer screen (an "Explain this account" page with fix buttons). The API and checks are ready.

## Scale pass 2 (2026-12-04, branch crew/be-explain2; not committed or deployed)

On a production-sized copy Explain took 5.0 s for a normal client, 21.3 s for the firm's internal client, and under 12 concurrent users every request timed out at 30 s and starved cheap endpoints.

**Concurrency guard (contract addition).** Explain, an Account audit run, the Account audit PDF rebuild, and the Audit record view and print all share one per-process gate (`src/utils/heavyGate.js`): at most **2** run at once, and the rest queue in arrival order.
- **Explain, the audit PDF rebuild and Audit record (view and print)** wait at most 20 s for a slot. After that they answer **`503`** with a `Retry-After` header (seconds) and `{ status: 503, message }`. Clients should retry after that delay.
- **The Account audit run** is a background job, so it waits without a limit. It now computes in time-budgeted batches (`runBatches(auditSteps(...))`) instead of blocking the event loop for the whole ledger.
- **Gate scope.** The gate covers the snapshot reads as well as the computation, so a queued report does not hold a pool connection either.

**No paging of Explain detail.** The response is already summary-shaped:
- issue refs are capped at 25 (with `refCount`);
- there is one timeline entry per statement, not per line;
- the per-line groups behind an issue (`groupLines`) are kept off the JSON.

The response therefore does not grow with the transaction count, and its shape is unchanged.

**In-memory hot spots fixed (identical output):**
- `payments/legacy-obligations.js` `derive`: three `Array.find` scans per payment (invoices, parents, open obligations), O(payments × invoices). It runs in Explain's AR figure (`arOutstanding` → `receipt-balances.readMany` → `legacy.plan`) for every client without an AR derivation. Now map lookups, first match wins as before.
- `accountAudit/account-audit-logic.js`:
  - the chronological ledger sort built its same-day rank table on every comparison;
  - invoice and retainer snapshot sorts re-parsed `created_at_exact` with a regex on every comparison (each payment adds a snapshot);
  - the statement gate re-parsed the newest statement's timestamp for every payment and write-off;
  - `unbilled_pre_bill_transactions` built a Date per row.
- `explain/*` itself was already linear after the first pass; nothing quadratic remained there.

**Still slow, not changed here:** `auditRecord/audit-record-service.js` `fullHistory` recomputes the whole Account audit (`balance` → `auditCustomerLedger`) once per reconstructed row and once per event group. That is O(N²) in a client's rows, and it runs before paging even for the paged view. It is gated now, but it needs an incremental balance to scale.

Tests: `test/endpoints/accountAudit/explain-scale.spec.js` (a synthetic 20,000-transaction client with known totals, and a 2 s in-memory bound) and `heavy-gate.spec.js`. Timing: `node scripts/bench-explain-scale.js [--src <other checkout>/src]`.
