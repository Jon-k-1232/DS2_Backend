# H10 baseline: frozen reader copies

The `*.js.txt` files here are byte copies of backend source files (listed with their sha256 in `manifest.json`).
They are frozen on purpose: the H10 equivalence tests (`test/integration/scenario-H10-equivalence.integration.spec.js`,
`test/integration/clean-room-regression.integration.spec.js`, `test/integration/performance-H10.integration.spec.js`)
run the frozen copy and the current `src/` file against the same data and require identical output. That guards
future refactors (performance work, restructuring) against silently changing what production returns today.

## Re-baseline of 2026-12-01

All 11 copies listed in `manifest.json` were re-baselined on 2026-12-01 from production backend commit `e687273`.
Each is a byte copy of the file as it is at that commit (verified identical), and `manifest.json` holds the new sha256
values, so the copies record production behavior as of 2026-12-01.

Why: intentional, reviewed changes since September (true aging, "billed means issued" in analytics, the historical AR
fixes, the `receiptBlocked` credit-lot flag, the additive Time Allocation `effort` block) made the September copies
stale. Refreshing only some of them mixed old and new frozen modules and broke comparisons, so all 11 move together.
The equivalence specs now compare the full output of the frozen and current readers with no one-sided stripping.
The only remaining normalizations are `canonical` (ordering of unordered SQL rowsets) and dropping `ledgerFingerprint`
from the frozen `receipt-ledger.read()` result, because `receipt-balances.readMany` never returns that field.

## Analytics realization update of 2026-12-04

Only `analytics__reporting-model.js.txt` was refreshed, from `f88f834`. It credits receipts and write-offs to
their original issue cohorts and discloses amounts whose cohort is unknown. Its synchronous event builder
provides the reference order and amounts for the batched report. The frozen analytics service loads this copy
for all six H10 report comparisons.

## Analytics refresh of 2026-12-04 (evening)

`analytics__reporting-model.js.txt` and `analytics__analytics-service.js.txt` are byte copies from
`cddd941`. The analytics history since `f88f834`, in integration order, includes these commits.

- `ca7febf` stops analytics reads and aborts the year-end ZIP when a request disconnects.
- `df19d62` merges the request-cancellation work into `crew/be-int3`.
- `75cabc5` yields every 128 rows during collection event generation, preserving event order and amounts.
- `7615f3d` accounts for NSF events and applies the reporting cutoff to derivations.
- `fd4ffa8` preserves cash funding for pending-check surplus credit and excludes wholly credited pending checks from collections at issue.
- `8e6ca3e` reconciles cash to collections using unused retainers and unapplied cash, including exclusions and rebill releases for surplus credit.
- `e7a5733` removes reconciliation fields from Client rates and balances cross-business retainer draws within each business.

## Invoice carry-forward update of 2026-12-11

`invoice__invoiceEligibility__invoiceEligibility.js.txt` and `invoice__unbilledWork.js.txt` are byte copies from the carry-forward change based on `ccab0a5`. Eligibility and pricing share the unbilled-work and linked-payment queries. Keeping both copies together lets the frozen reader reproduce the grid’s work counts and totals.

## Procedure for a future re-baseline

Only do this after a review shows the output changes are intended. A failing equivalence test is not by itself a
reason to re-baseline.

1. Review the diff between the frozen copy and the current `src/` file, and confirm each behavior change was
   intended and reviewed.
2. Copy the current `src/` file over the fixture, byte for byte (same file name pattern: path with `/` as `__`, plus `.txt`).
3. Compute its sha256 and update the entry in `manifest.json`.
4. Record the source commit and date here (a new section like the one above), and list which copies were refreshed (ideally all of them, together, so frozen modules never mix generations).
5. Run the H10 specs and confirm they pass.
