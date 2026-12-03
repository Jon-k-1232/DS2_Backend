# API matrix fixes, 2026-12-03

## Time tracker staff

The create request takes a user ID. The update and delete routes take the generated staff membership ID. The matrix now captures that ID from the create response by matching the requested user. Previously it reused the user ID, and a zero-row update or delete appeared to succeed. Both happy paths still require HTTP 2xx. A missing or other-account membership returns HTTP 404.

## Job types

Job type descriptions are limited to 2,000 characters on create and update. The database column has no declared length limit. The API enforces the limit before writing.

## Billing, collections, and recurring work

- Payment and write-off forms take positive amounts, including pending-payment approval. Their ledger rows store negative credits. This changes the older payment and write-off tests that accepted negative form input. The retainer form explicitly accepts either sign as funds held. The matrix now tests signed retainer creates and edits in isolation and checks both stored balances against the negative magnitude. See [Retainers and prepayments](../ledger/retainers-and-prepayments.md).
- Write-off create and edit accept `writeoffReason` or `writeOffReason`, with a 50-character limit. Deletion takes only `writeoffID` or `writeOffID` and obtains all amounts, dates, and ownership from the stored row. The matrix exercises the accepted reason on saves and the record ID on deletion. See [Write-offs and adjustments](../ledger/write-offs-and-adjustments.md).
- Recurring preparation supports an omitted business filter. A supplied reason enters the audit context and follows the 2,000-character limit. Skipping a prepared charge uses its latest version, which the preceding edit increments. See [Recurring billing](../work/recurring-billing.md).
- A cutover with subsequent financial activity correctly refuses amendment. The matrix uses the reviewed manifest guards to expect HTTP 409 for that fixture. Reassigning work requires a different business and a shared or compatible job. The matrix gives the transfer its own unissued work entry on a shared job. Credit transfers identify their two businesses with `sourceEntityId` and `destinationEntityId`. See [Billing entities](../platform/billing-entities.md).
- A duplicate scan requires an audit reason. Its successful request now supplies one, and the matrix checks a missing reason separately. See [Duplicate review](../ledger/duplicates.md).
- Receipt exception flags and resolutions take effect on the server’s billing day. Credit memo reversal takes the full amount from the original memo. The matrix probes editable dates and amounts only on actions that accept them. See [Receipts and obligations](../ledger/receipts-and-obligations.md) and [Invoice corrections](../ledger/invoice-corrections.md).
- Invoice exception reversal and resolution reuse the reason saved when the exception was flagged. The reversal request needs only the path IDs. Resolution additionally supplies the action. The reason length check belongs on the flag request.

## Customers, analytics, accounts, audit records and authentication

Customer edits, deletions and rate agreement writes now return their validation, ownership and conflict status over HTTP. Customer statements and both account audit list aliases return 404 for an unknown or foreign client. A known client with no audits still gets 200 and an empty list. Account creation, account updates and customer edits require a nonempty object. The customer list validates pagination before converting it to an offset.

The Google login fixture supplies a verified identity for an active user, and the renewal fixture sends a valid session. Both should succeed. The isolated launcher's clean environment omitted the JWT expiry required by the signing library. The launcher now supplies a ten-minute expiry. The matrix checks the documented 400 for a missing Google credential and 401 for a rejected credential. Google sign-in refusals include the frontend's `message` field and preserve the legacy `error` field.

Audit history and record generation both read the activation timestamp from the singleton `audit_policy` row created by migration 026. A schema-only dump omits that row. The matrix now initializes it before seeding customers so the history and archive requests exercise the normal audit policy and retain their 2xx expectations.
