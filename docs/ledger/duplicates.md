# Possible duplicates

**H6 navigation:** Time & Work → Possible duplicates: `/work/duplicates`; duplicateId query links remain supported. [Route/permission and bookmark rules](../platform/workspace-navigation.md).

Owner decision 4 is implemented by `duplicates/duplicates-service.js`, `duplicates-router.js`, migration 024, common grid badges and frontend `/work/duplicates`. All four routes require authenticated Manager/Admin/Super Admin/Owner, exact session account, session actor and a reason for mutations. They never provide an invoice unlock.

| Route | Inputs and result |
|---|---|
| GET `/duplicates/:accountID/:userID` | Optional `customerId`, `status=open` (default) or `all`. Returns `duplicates` with current candidate/original rows, original detection snapshots, status/reason, owning invoice lock/ID and chronological history. Missing source is explicit. |
| POST `/duplicates/:accountID/:userID` | `{kind, recordId, canonicalId?, reason}`; kinds transaction/payment/writeoff/retainer. IDs positive int32. Both rows must belong to account and same customer; retainer snapshots are refused. A manual flag need not satisfy the automatic matching rule. Returns `duplicate`. |
| POST `/duplicates/scan/:accountID/:userID` | `{customerId?, reason}`. Scans the selected customer or account, holding customer locks in ID order. Returns number `created` and message; records scan reason/actor even with zero new matches. |
| POST `/duplicates/:duplicateID/resolve/:accountID/:userID` | `{action:'dismiss'|'remove', reason}`. Dismiss records not-a-duplicate without changing money. Remove uses existing atomic deletion cores and saves affected ledger before/after. Returns updated `duplicate` and message. |

Reasons are trimmed strings of 1–2000 characters. Actual HTTP statuses: 400 invalid kind/IDs/self-reference/filters/action/reason/customer mismatch; 401/403 auth/role/account; 404 missing/foreign customer/source/flag; 409 already reviewed pair, repeated resolution, sent record, source changed since flagging, or linked/dependent deletion refusal; 500 database failure. All mutation/evidence writes roll back together. These routes use no object storage. The row ID to delete is always stored in the flag, never supplied at resolution time.

Automatic detection runs inside each manual create route transaction. Same account/customer/kind, identical signed stored cent amount and calendar dates within three days are necessary. Additional normalized evidence (trim, collapse whitespace, lowercase) is required:

| Kind | Additional evidence |
|---|---|
| Work | Same type, job, employee, work-description ID, quantity, unit cost, billability and nonblank detailed description. |
| Payment | Nonblank matching reference and same method. Excludes retainer-funded payments, reversals and pending-import markers. |
| Write-off | Same type, job and nonblank write-off reason. |
| Retainer receipt | Root only, same hold type and nonblank reference+method; if neither has a reference, nonblank matching display name. Generated overpayment/cancelled roots and snapshots excluded. Manually held prepayments remain eligible. |

The review scan uses the work and write-off rules above. Even when the amount and date match, work entries require a nonblank matching detailed description and write-offs require a nonblank matching reason. Known tracker-generated work linked by a non-null timesheet-entry ID in `ai_category_training_examples` is excluded.

For root retainer deposits, standalone legacy payments and receipt headers, the scan compares entries of the same kind, account, client, business, billing day and amount. References must match after normalization, or both must be blank. A retainer label is optional. The scan reviews a pair of reconstructed receipts of the same legacy kind through their original records. It skips balance snapshots, transfers between businesses, receipt application postings, receipts with a reversal event and legacy payments with a reversal posting.

Legacy rows without reliable provenance can be advisory candidates. The scan writes review flags and history. Manual entry and its automatic detection evidence are saved atomically. The pair index is symmetric and includes resolved flags, so repeating a scan does not reopen a dismissed pair. An explicit manual flag can reopen a resolved review when the candidate has changed, replacing its detection snapshots while appending new immutable history. Unchanged resolved pairs still return 409.

Common grids display a **Possible duplicate** badge linking to the review. The list shows both records and their amounts/dates/references, current state and audit history. Supply a reason to scan/flag/dismiss, or choose Remove duplicate then Confirm removal. The UI disables removal for known sent/missing sources; the server rechecks under the customer lock. Removal closes other open pair flags involving the removed source atomically. History retains detection snapshots and ledger before/after evidence; its rows are DB-protected against update/delete.

Sent duplicates return 409 naming the invoice. Open invoice history to inspect supported exceptions; the current bounced-check workflow only reverses selected eligible payments. It cannot delete duplicate work/retainers/write-offs or act as a generic unlock. Original PDFs never change. New correcting workflows require a separate owner decision; unsupported locked removal is explicitly refused.

Balances do not change on detection, flag, scan or dismissal. Removal adjusts job totals, invoice snapshots, payments and retainer draws using their existing dependency/ordering rules. See [hand oracle and route tests](../scenarios/10-owner-retainers-duplicates.md) and the [design record](../decisions/2026-09-24-owner-decisions.md).

A source edited since detection cannot be removed by that old flag. Dismiss it and create a fresh manual review against the current entry. This prevents stale confirmation from deleting changed money.

## Owner run 3

Credit statements lock at finalize exactly like debit statements; duplicate flags never unlock them. Scenario16 removes duplicate unissued work while preserving issued evidence, then continues through bounced-check reversal, refund and optional credit issuance. See the [owner decisions](../decisions/2026-09-24-owner-decisions.md) and [combined scenario](../scenarios/16-owner-combined.md).


## Owner decision 6 — hard Audit Record

Migration026 captures changes to this feature's audited customer/financial records through database triggers, including indirect writes, imports and deletes, with session actor/name, source, reason, request correlation and field-level before/after evidence. Rollbacks leave no events. The client profile **Audit Record** tab (Admin/Super Admin only) is separate from AI Audit and provides deterministic rolling balances, history, verified immutable PDF creation and exact reopening. See [the audit ledger contract](../platform/audit-ledger.md) for table coverage, API errors, historical reconstruction and integrity limits. Draft invoices remain editable and write nothing to the ledger; **finalize means sent and locked**. Existing narrow exception and retainer/duplicate rules remain in force.

## H1 business scope (2026-09-26)

Financial records returned to duplicate review include effective business attribution and business-scoped ledger reads. Duplicate removal remains subject to the stored record’s entity/sent guards. H3 applies the owner’s Admin/Super Admin-only rule to removal holding money; flag/dismiss behavior stays unchanged.

[Business entity contracts and rules](../platform/billing-entities.md) and [H1 results](../decisions/2026-09-26-run-H1-results.md) supersede earlier account-wide scope descriptions.


## H2 update — 2026-09-26

H2 adds kind `payment_receipt` and receipt-level date/method/reference/amount detection within client/business. A reasoned acknowledgement retains duplicate evidence. Applications of one check do not become duplicate cash receipts. Immutable receipt rows cannot be deleted from duplicate review; use the admin-only complete unissued cancellation or issued correction workflow. Flagging/dismissal remain unchanged. H3 implements the broader existing monetary-removal permission retrofit.


## H3 update — 2026-09-26

Resolve `action=remove` now requires admin or super admin; managers/employees cannot remove money. Flag, scan and dismiss retain existing permissions. The review screen hides Remove/Confirm for nonadmins and explains why. Issued duplicate financial records remain locked; use a supported invoice correction where appropriate.

[Correction contracts](../ledger/invoice-corrections.md) and [H3 results](../decisions/2026-09-26-run-H3-results.md).

## H8 readable review history

Duplicate list responses add the same-account client display name and resolve each history event's `actor_name`, including inactive staff. The review shows names rather than raw client/staff IDs. Record identifiers needed to select a candidate remain explicit. Labels are read-time presentation only: flags, reasons, removals, permissions and append-only history are unchanged.
