# H10 baseline: frozen reader copies

The `*.js.txt` files here are byte copies of backend source files (listed with their sha256 in `manifest.json`).
They are frozen on purpose: the H10 equivalence tests (`test/integration/scenario-H10-equivalence.integration.spec.js`,
`test/integration/clean-room-regression.integration.spec.js`, `test/integration/performance-H10.integration.spec.js`)
run the frozen copy and the current `src/` file against the same data and require identical output. That guards
future refactors (performance work, restructuring) against silently changing what production returns today.

## Re-baseline of 2026-12-01

Four copies were re-baselined on 2026-12-01 from production backend commit `e687273`:

- `accountsReceivable__accounts-receivable-service.js.txt`
- `accountsReceivable__obligation-aging.js.txt`
- `analytics__analytics-service.js.txt`
- `analytics__reporting-model.js.txt`

Each is a byte copy of the current `src/` file, and `manifest.json` holds the new sha256 values. These four `src/` files
are identical to `e687273` (checked with `git diff`), so the copies record production behavior as of 2026-12-01.

Why: intentional, reviewed changes since September made the September copies stale. They are true aging,
"billed means issued" in analytics, and the historical AR fixes. The old copies no longer described production, so
comparing against them failed for the right reasons and could not guard anything.

## Copies that were NOT refreshed

- `payments__receipt-ledger.js.txt`: `scenario-H10-equivalence` strips `receiptBlocked` from the current output only,
  so the September copy is still the right comparison. Refreshing it would remove the difference that test accounts for.
- `invoice__invoice-service.js.txt` and `invoice__createInvoice__createInvoiceQueries.js.txt`,
  `invoice__invoiceEligibility__invoiceEligibility.js.txt`, `accountAudit__account-audit-service.js.txt`,
  `corrections__corrections-service.js.txt` and `payments__legacy-obligations.js.txt`: the invoice, account-audit,
  corrections and legacy-obligations copies still match their tests, so there was no reason to move them.

## Procedure for a future re-baseline

Only do this after a review shows the output changes are intended. A failing equivalence test is not by itself a
reason to re-baseline.

1. Review the diff between the frozen copy and the current `src/` file, and confirm each behavior change was
   intended and reviewed.
2. Copy the current `src/` file over the fixture, byte for byte (same file name pattern: path with `/` as `__`, plus `.txt`).
3. Compute its sha256 and update the entry in `manifest.json`.
4. Record the source commit and date here (a new section like the one above), and list which copies were and were not refreshed, with reasons.
5. Run the H10 specs and confirm they pass.
