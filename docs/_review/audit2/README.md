# Audit 2 (2026-12-01): suspected money defects, reproduced and fixed

Read-only code audits of release a794ba1 listed 31 suspected defects:
- the statement engine, locks and the three balance views: `FINDINGS-engine-views.md`;
- receipts, corrections and Accounts Receivable: `FINDINGS-receipts-ar.md`.

**Rule.** Each plausible finding got a reproduction test that fails while the defect is present. A test that failed on the release candidate counted as a confirmed defect, which was then fixed. Every reproduction test runs on synthetic data: tenant 9001 in `ds2_scenarios`.

## Outcome

| ID | Outcome | Test |
|---|---|---|
| a2a-DEF-01 float cents in totals | fixed (one `round2`, half cents away from zero) | `test/endpoints/invoice/audit2-engine-repro.spec.js` |
| a2a-DEF-02 self-referencing parent | fixed: Engine, Audit and AR all read it as a parent | `scenario-A2-a2a-DEF-02` |
| a2a-DEF-03 / a2b-D7 same-day parents with equal or null numbers | fixed: chains are grouped by root id; dates compare as calendar days | `audit2-engine-repro`, `scenario-A2-a2b-D7` |
| a2a-DEF-06 retainer draw relabelled by a method edit | fixed: draws are found by retainer link or marker | `scenario-A2-a2a-DEF-06` |
| a2a-DEF-07 absorption fallback crossing businesses | fixed: scoped to the statement's business, decided from the latest snapshot | `scenario-A2-a2a-DEF-07` |
| a2b-D1 work on another business's job | fixed: Audit uses the engine's eligibility rule | `scenario-A2-a2b-D1` |
| a2b-D2 absorbed chain with no absorber failed AR for the whole account | fixed: the client is isolated and flagged `ledger_inconsistent`, and the views agree | `scenario-A2-a2b-D2` |
| a2b-D3 one draw funding charges on both sides of the cutoff | fixed: the whole draw is deferred, so Engine = Audit | `scenario-A2-a2b-D3` |
| a2b-D4 bounced check on a deactivated business | fixed: the reversal is allowed (history, not new business) | `scenario-A2-a2b-D4` |
| a2b-D5 billing year from the server clock | fixed: Phoenix "today" | `audit2-engine-repro` |
| a2b-D5 aging east of UTC | deferred (production and CI run America/Phoenix) | — |
| a2b-D6 void-and-rebill order; cross-business locks | fixed: `ledgerNow`; locks are per business (migration 063) | `scenario-A2-a2b-D6`, `sent-locks-per-business` |
| a2b-D8 deferred-draw eligibility; audit dates | fixed | `scenario-A2-a2b-D8` |
| a3a-D1 cash refund of memo credit while the client owes | fixed: the refundable amount is capped by the negative billed balance on the refund date and today | `scenario-A2-a3a-D1` |
| a3a-D2 future-dated payment | fixed: HTTP 400 on create, date edit and pending approval | `scenario-A2-a3a-D2` |
| a3a-D4 cancelled receipt in cash received | fixed: preview, PDF and receivables report | `scenario-A2-a3a-D4` |
| a3a-D5 over-long payment reference gave HTTP 500 | fixed: HTTP 400 at 50 characters | `scenario-A2-a3a-D5` |
| a3a-D8 deactivation guidance for flagged-check credit | fixed | `scenario-A2-a3a-D8` |
| a3b-D1 historical AR for absorbed and backdated items | fixed | `scenario-A2-a3b-D1` |
| a3b-D3 buckets did not sum to the total; CSV had no unknown-age column | fixed: issued credit nets oldest first; `Unknown age` column appended | `a2-a3b-D3-year-end-ar-unknown-age.spec.js` |
| a3b-D4 AR date sort | fixed | `scenario-A2-a3b-D4` |
| a3b-D5 AR last-payment fields | fixed: from receipts that were not reversed | `scenario-A2-a3b-D5` |
| a3b-D6 flagged-check credit shown as spendable | fixed | `scenario-A2-a3b-D6` |
| a3b-D7 bounce of a pending payment restored debt as unknown age | fixed: only the bounced share reopens | `scenario-A2-a3b-D7` |
| a3b-D8 recorded-through cutoff with a Phoenix session | fixed | `scenario-A2-a3b-D8` |
| a3b-D2 tomorrow's invoice in live AR | DESIGN (`accounts-receivable.md`: not-yet-effective charges are excluded) | — |
| OPEN-D1 open obligations include tomorrow's invoice | deferred: the first fix was reverted because it could refuse a valid receipt | — |
| a3a-D3, a3a-D6, a3a-D7 | DESIGN (see the findings files) | existing specs |

## Production-copy check

Run on the local copy of production, read-only, 2026-12-01:
- **Drift check:** all 1,017 client and business rows are identical before and after the fixes (next statement, Audit, outstanding and AR). Drift is 0, and $38,574.50 is outstanding.
- **AR differences:** only the last-payment fields of 2 clients changed (a3b-D5): retainer deposits now count as money received.

Deferred edge cases are tracked on Trello card #97.
