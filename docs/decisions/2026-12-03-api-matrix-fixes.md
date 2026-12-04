# API matrix fixes, 2026-12-03

## Time tracker staff

The create request takes a user ID. The update and delete routes take the generated staff membership ID. The matrix now captures that ID from the create response by matching the requested user. Previously it reused the user ID, and a zero-row update or delete appeared to succeed. Both happy paths still require HTTP 2xx. A missing or other-account membership returns HTTP 404.

## Job types

Job type descriptions are limited to 2,000 characters on create and update. The database column has no declared length limit. The API enforces the limit before writing.

## Billing, collections, and recurring work

- Payment, write-off, retainer and quote requests require a positive amount with at most two decimal places. Pending-payment approval uses the payment rule. Payments, write-offs and retainer deposits store negative credits. The matrix checks both stored retainer balances.
- Correction, 2026-12-04: the owner decision makes a negative entry on a new payment, write-off or retainer one credit. The three create routes accept a non-zero negative with at most two decimals and store −|amount|, exactly as for the positive entry. They still refuse zero, nonnumbers and three or more decimals. Edits, pending-payment approval, quotes and Receive payment receipts keep the positive-only rule. The matrix expects 2xx and the single stored credit for a negative create, and still probes zero and sub-cent create amounts.
- Write-off create and edit accept `writeoffReason` or `writeOffReason`, with a 50-character limit. Deletion takes only `writeoffID` or `writeOffID` and obtains all amounts, dates, and ownership from the stored row. The matrix exercises the accepted reason on saves and the record ID on deletion. See [Write-offs and adjustments](../ledger/write-offs-and-adjustments.md).
- Recurring preparation supports an omitted business filter. A supplied reason enters the audit context and follows the 2,000-character limit. Skipping a prepared charge uses its latest version, which the preceding edit increments. See [Recurring billing](../work/recurring-billing.md).
- A cutover with subsequent financial activity correctly refuses amendment. The matrix uses the reviewed manifest guards to expect HTTP 409 for that fixture. Reassigning work requires a different business and a shared or compatible job. The matrix gives the transfer its own unissued work entry on a shared job. Credit transfers identify their two businesses with `sourceEntityId` and `destinationEntityId`. See [Billing entities](../platform/billing-entities.md).
- A duplicate scan requires an audit reason. Its successful request now supplies one, and the matrix checks a missing reason separately. See [Duplicate review](../ledger/duplicates.md).
- Receipt exception flags and resolutions take effect on the server’s billing day. Credit memo reversal takes the full amount from the original memo. The matrix probes editable dates and amounts only on actions that accept them. See [Receipts and obligations](../ledger/receipts-and-obligations.md) and [Invoice corrections](../ledger/invoice-corrections.md).
- Invoice exception reversal and resolution reuse the reason saved when the exception was flagged. The reversal request needs only the path IDs. Resolution additionally supplies the action. The reason length check belongs on the flag request.

### Breaking change for retainer and quote clients

Retainer create and update previously accepted negative `unitCost`, and quote create and update accepted a zero `amount_quoted`. Those requests now return HTTP 400. For a retainer with a stored starting balance of −12.50, populate the edit form with 12.50 and submit `"12.50"` when setting the amount. Omit `unitCost` for metadata-only edits. Retainer create accepts a negative `unitCost` again under the 2026-12-04 correction above; retainer update does not. Quote edits, including edits to an existing zero-dollar quote, require a positive amount. [Retainer API](../ledger/retainers-and-prepayments.md#body-fields) · [Quote API](../work/quotes.md#3-api-reference)

Validation deliberately rejects sub-cent inputs, including the result of JavaScript’s `0.1 + 0.2`, and strings such as `"1e2"`. Clients should submit decimal text from the currency field or format a calculated cent amount before serialization, for example `"0.30"`.

The archived frontend tests cover signed retainer credits. The UI review found an active retainer add form, a disabled retainer edit route and a read-only quote register. The frontend source is outside this backend worktree, so current request payloads still need verification for this release. For the release check, inspect the outgoing request for a 12.50 deposit, an edit of a stored −12.50 retainer and any enabled quote add/edit form. The submitted `unitCost` or `amount_quoted` must be positive and have at most two decimal places. Check that zero, negative and sub-cent entries show a validation error. Update incompatible forms in the same release. Correction, 2026-12-04: the new payment, write-off and retainer forms must submit a negative entry such as `-25.00` instead of refusing it, because the backend stores it as one credit. In the frontend e2e run against master, `user-mistakes-financial.spec.js` "negative entry is one credit, never a reversal" timed out for all three kinds, waiting 20 s for a create response that never came. The form did not submit, so the refusal came from the browser, not the API. Edit forms, Receive payment and quotes still refuse negatives. [Archived frontend test results](../scenarios/evidence/pass4/frontend-jest-results.json) · [Retainer forms](../ledger/retainers-and-prepayments.md#1-purpose-and-ui) · [Quote register](../work/quotes.md#h8-readable-register)

## Global database error responses

When the global error handler recognizes an unexpected database failure, it returns HTTP 500 with `{"status":500,"message":"An unexpected error occurred."}`. Previously it returned `{"message":"Server error"}`. Clients that matched the old text should use the HTTP status to detect failure. SQL statements and driver details stay out of the response.

## Customers, analytics, accounts, audit records and authentication

Customer edits, deletions and rate agreement writes now return their validation, ownership and conflict status over HTTP. Customer statements and both account audit list aliases return 404 for an unknown or foreign client. A known client with no audits still gets 200 and an empty list. Account creation, account updates and customer edits require a nonempty object. The customer list validates pagination before converting it to an offset.

The Google login fixture supplies a verified identity for an active user, and the renewal fixture sends a valid session. Both should succeed. The isolated launcher's clean environment omitted the JWT expiry required by the signing library. The launcher now supplies a ten-minute expiry. The matrix checks the documented 400 for a missing Google credential and 401 for a rejected credential. Google sign-in refusals include the frontend's `message` field and preserve the legacy `error` field.

Audit history and record generation both read the activation timestamp from the singleton `audit_policy` row created by migration 026. A schema-only dump omits that row. The matrix now initializes it before seeding customers so the history and archive requests exercise the normal audit policy and retain their 2xx expectations.
