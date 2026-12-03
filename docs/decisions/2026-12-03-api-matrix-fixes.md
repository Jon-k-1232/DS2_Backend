# API matrix fixes, 2026-12-03

## Customers, analytics, accounts, audit records and authentication

Customer edits, deletions and rate agreement writes now return their validation, ownership and conflict status over HTTP. Customer statements and both account audit list aliases return 404 for an unknown or foreign client. A known client with no audits still gets 200 and an empty list. Account creation, account updates and customer edits require a nonempty object. The customer list validates pagination before converting it to an offset.

The Google login fixture supplies a verified identity for an active user, and the renewal fixture sends a valid session. Both should succeed. The isolated launcher's clean environment omitted the JWT expiry required by the signing library. The launcher now supplies a ten-minute expiry. The matrix checks the documented 400 for a missing Google credential and 401 for a rejected credential. Google sign-in refusals include the frontend's `message` field and preserve the legacy `error` field.

Audit history and record generation both read the activation timestamp from the singleton `audit_policy` row created by migration 026. A schema-only dump omits that row. The matrix now initializes it before seeding customers so the history and archive requests exercise the normal audit policy and retain their 2xx expectations.
