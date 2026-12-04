# Client-visible database errors

Review of the 1 unit and 47 synthetic integration failures after `a85a5e3`. The path matrix checks both the HTTP status and the JSON envelope. Exact response-body assertions also catch diagnostics added under a second key.

| CI cases | Decision |
| --- | --- |
| Billing-review transaction edit (1 unit) | Restore HTTP 500 with only `{"message":"The transaction could not be updated."}`. The cascade rollback case in lifecycle 08 checks the same response. |
| Path matrix 02 (10), 04 (1), 07 (4), 14 (2), H9 (1) | The nine global read faults in 02, Google login logging, tracker storage, sent-lock decoration and selected-job label lookup use HTTP 500 with only `{"message":"Server error"}`. Replace assertions on the injected exception. The tenth read in 02, single work description, keeps HTTP 200 with body status 500 and its fixed lookup message. |
| Path matrix 10 (4) | A nested account insert failure uses the global 500. The three recurring-client races keep their original HTTP 500, message-only envelope and missing-row or refresh instruction. The service identifies these races after validation so the router can return their application-authored messages. |
| Path matrix H8 (1) | Name and receipt-invoice lookup failures keep the envelope of the reader that failed. Single retainer, single work description and active quotes use HTTP 200 with body status 500 for unexpected read faults. Global readers use a message-only 500. Invoice and ledger readers use their operation-specific 500 bodies. |
| Lifecycle 08 (1), 12 (14), 13 (1), 14 (3) | Restore the job-save fallback, the invoice exception message confirming that nothing was committed, and the ledger action message confirming that no changes were saved. The separate manual-create duplicate-evidence case expected injected failure text and now checks the mapper’s HTTP 500 and `An unexpected error occurred.` |
| What-if 06 (2) | Restore the user-deletion fallback about tied data. A user-update trigger fault uses the mapper’s generic 500. Keep the retry and row checks for both. |
| Transaction ledger seams (3) | A foreign-key violation returns HTTP 409 and `A related record is missing or still in use.` An invalid date returns HTTP 400 and `Enter a valid date or time.` Division by zero after payment sync returns the generic 500. Each body carries the same status as HTTP. |

The scenarios still check the writes reached before each injected fault, the rolled-back or preserved rows, and the retry outcome wherever the original test covered them. These changes affect error presentation after the service returns or throws.

## Frontend e2e expectation to update: used retainer deletion (2026-12-04)

`tests/user-mistakes-delete.spec.js:57` ("used retainer cannot be deleted") in the frontend e2e suite expects `refusal.status` 500 from `DELETE /retainers/deleteRetainer/`. The backend now returns HTTP 422 with `status: 422` and the same message: "This row is a draw-down entry on retainer #N. Delete the payment or time/charge entry that drew on it instead." **422 is correct and stays.** The refusal is a business rule on a valid request (`ruleError`, default 422, in `src/endpoints/retainer/retainer-logic.js`), not a server fault. The [retainer API contract](../ledger/retainers-and-prepayments.md#3-api-reference) already documents 422 for draws, cancellations and linked payments or transactions. A 500 would tell the client to retry an action that can never succeed.

Update the frontend assertion to `expect(refusal.status).toBe(422)` and keep the message, alert and unchanged-balance checks. The e2e suite lives in the frontend repository, so this backend branch makes no change for it.
