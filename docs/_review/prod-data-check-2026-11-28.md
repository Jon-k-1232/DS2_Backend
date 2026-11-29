# Production data check: is it the database or the app? (2026-11-28)

**Question.** With the fixes on `review/full-audit-2026-09`, run the app on a copy of today's production database. Where something is wrong, is the data the problem, or does the app need adjusting?

**Short answer.** **Mostly the data.** The new app computes balances consistently on real data: Create Invoice, Account Audit and AR agree to the cent for every client and business, and every page tested responds in about a second or less. Every migration and rollout tool works on current production data, with one ordering correction (migration 051, fixed in the docs). The wrong numbers come from historical records the old app created, above all **mis-tagged payments that make about a third of what clients appear to owe already paid**. A handful of app adjustments are still worth making, mainly around the firm's own internal clients.

**Update, same day: the app in production today.** The answer above is about the fixed branch. Production still runs the June code (`master` 45a57e9), and that code is **also** part of the problem. It computes what each client owes today exactly as the fixed branch does, so a wrong balance today is a data problem. But it is still making new mistakes on every billing run: it credits bill-day write-offs twice, it truncates every billed line to whole hours and dollars, and its AR page leaves some balances out. See [Part 2](#part-2-what-the-app-in-production-shows-today).

Clients are referred to by ID only.

## How it was done

1. **Copy production.** A read-only `pg_dump` of `ds2_prod` (session forced read-only; 58 s, 14 MB), restored on this Mac into three local databases. Nothing was written to production.
   - `ds2_prod_pre_1128`: left exactly as production is.
   - `ds2_prod_1128`: taken through the documented rollout.
   - `ds2_prod_fix_1128`: the same rollout, with the existing mis-tag repair applied first.
2. **Rehearse the rollout.** Migrations 019 → 020–049 (044's guard before 043), the H2 cutover amendment, the legacy obligation derivation, then 051. The rehearsal tools ran from throwaway copies whose only change was to accept these database names; they still connect only to the local Docker Postgres.
3. **Check balances and data.**
   - `drift-check.js`: engine vs Account Audit vs AR, read-only.
   - The six read-only `scripts/review-2026-09` anomaly reports and the mis-tag dry run.
   - The same reports on the September snapshot, for comparison.
   - SQL breakdowns.
4. **Use the app.** The fixed backend ran against the migrated copy, with email, schedulers and AWS off. Pages were exercised in Chrome as the super-admin user, timing every API call.

## Snapshot of production (2026-11-28)

339 clients, 2,341 invoices, 43,744 work entries, 1,041 payments, 54,257 job rows; latest work 2026-11-25.

## Results

### Rollout rehearsal: works on today's data
- **019 ledger normalization.** All 904 reviewed rows applied; none skipped, so nothing in them changed since the September snapshot.
- **Migrations 020–049** apply cleanly. 028 took 30 s, 030 took 15 s and 045 took 50 s.
- **Cutover amendment** (76,558 rows to the default business) and **legacy aging** (308 client/business scopes, $38,574.50 billed, $0 unresolved) apply and reconcile scope by scope.
- **Ordering bug found and fixed (docs).** Migration 051, today's tracker-minutes backfill, writes one audit event per tracker row (32,814). Applied before the amendment, those events make the amendment refuse with "Billing or financial decisions have resumed." Applied last, everything works. The order is now in `migrations/README.md`, `docs/platform/operations.md` and FINAL_REPORT §24.1.
- **Drift 0** across 1,017 client × business comparisons. All three views show **$38,574.50** owed.

### Old rule vs new app
The old production rule (the newest parent's remaining balance, same-day parents added) gives **$40,137.50**. The new app gives **$38,574.50**. The $1,563.00 difference is two clients whose parent invoice still shows a balance while its latest snapshot is paid ("mirror desync"):
- **Client 97** (inactive): production shows $105 owed; the new app shows $0, which is correct.
- **Client 2**: production shows $2,916; the new app shows $1,458. The true figure is most likely **$0**. The remaining $1,458 comes from a zero-charge **duplicate statement** issued the same day (INV-2026-00189 beside INV-2026-00188). That is a data problem.

### Data problems (the database), largest first

| # | Problem | Size | Effect | Fix |
|---|---|---|---|---|
| D1 | **Mis-tagged payments.** Recorded against an older statement chain, so billing never sees them. | 26 repairable ($22,569) plus 95 historical ($46,586.50). All dated on or before 2026-05-19, so none new since the June fix. | **7 payments, $12,276, are counted as still owed** (clients 80, 37, 79, 68 and others). That is 32% of the $38,574.50 shown as owed. 19 more ($10,293) sit on clients already at $0, so they may be unapplied credits. | `scripts/repair-mistagged-payments.js --apply` fixed exactly those 7 on a copy. After the full rollout, the amount owed became **$26,298.50**, still with drift 0. Run it in production **after 019 and before 020** (accountant sign-off). The 19 and the 95 need manual review. |
| D2 | **Bill-day write-offs applied twice** (an old engine bug, since fixed). | 12 clients, $8,331.75 supported (15 clients, up to $12,208 possible). | Those clients' balances are understated. | Accountant review using `billday-writeoff-double-credit.js` output; no automatic repair. |
| D3 | **Same-day duplicate statements.** | 14 pairs (4 in 2026); 1 qualifies for the automatic repair. | Client 2 shows $1,458 that is most likely not owed. | `same-day-duplicate-statements.js` (1 automatic, 13 manual). |
| D4 | **Stale parent figures** (parent shows a balance, latest snapshot paid). | 2 parents, $1,563. | Wrong in the **current** production app; correct in the new app. | Optional `mirror-desync.js --apply` for consistency. |
| D5 | **The firm's own clients (5 and 6) as billable clients.** | $1.53M of internal time saved as billable (34,000 entries) and $1.57M of write-offs used to clear it. 2,816 more billable internal entries since 2026-09-23, because production still runs the old code. | Both appear in Create invoices as **credit statements** (−$11,836 and −$16,153.50). The internal client profile takes 1.85 s instead of about 0.1 s. Reports already exclude them by default. | App change A1 below, rather than rewriting 34,000 historical rows. The branch already records new internal time as non-billable. |
| D6 | **Write-offs never linked to the statement that used them** (old model). | 287 "pending" write-offs, $115,576.07 (98 clients), dated before the client's latest statement. | Harmless for balances (the engine's date rule handles them; drift 0), but the write-off register makes them look unapplied. | Accountant awareness. The branch links new write-offs to their statement. |
| D7 | **Stale unbilled work** (dated on or before the client's latest statement, never billed). | 174 entries, $13,231.75, 61 clients. Up from 51 clients in September; this is the only number still moving. | Late-entered work. Check that each entry should be billed. | `stale-unbilled-work.js` for next-bill review. |
| D8 | **Payment-total sign exceptions** (the 14 that migration 019 cannot normalize). | 14 parents. | Historical. | Accountant (already listed in the rollout). |
| D9 | **Work entries with a missing or wrong-client job.** | 14 entries, $674. | Can't be billed correctly. | `null-job-transactions.js` (0 automatic). |
| D10 | **Future-dated typos.** | 41 entries, $965.50 (dated 2027–2058, 2 clients). | Shown as future-dated in WIP. | Correct the dates. |
| D11 | **Unbilled work on inactive clients.** | 18 entries, $1,381.50, 9 clients. | Never billed. | Bill, write off or reactivate. |

D1–D4 and D8–D9 are **identical to the September snapshot**: no new damage of those kinds in two months.

### App adjustments (the code)

| # | Adjustment | Why | Size |
|---|---|---|---|
| A1 | Leave internal clients (`INTERNAL_CUSTOMER_IDS` plus the resolved internal set) out of Create invoices, AR and client balance totals, as the reports already do. | Otherwise the firm can issue a credit statement to itself, and its own clients clutter month-end. | Small |
| A2 | Show recurring-plan notices on Create invoices only when something is due or needs review. | All 8 recurring clients show a permanent "0 due periods remaining, 34–38 earlier periods excluded" notice, which pushes the billing grid down the page. | Small |
| A3 | Stop inserting a new job row on every entry when the job total doesn't really change (non-billable or $0 entries), or keep job totals out of the job table. | Job "version" rows are 77% of all jobs (41,983 of 54,257) and still grow by 1,000–2,500 a month. The job picker copes; the internal client's profile is 19× slower. | Medium. **Partly done (branch, unit-tested, not measured on production data):** a new work entry or generated recurring charge writes no job row when the row would be identical: same total, same business stamp, and the current row is also the family's newest across every business ([jobs](../work/jobs.md#no-identical-version-rows-2026-11-28)). Edits, moves, deletes and recomputes still write one row each, as before. Non-billable work with an amount (including internal tracker time) still changes the total and still writes a row. Existing rows untouched. |
| A4 | Clear or expire "rows held for review" and "tracker processed" notifications once handled. | The owner has 113 unread, back to May. | Small |
| A5 | Rollout order for migration 051. | See above. | **Done (docs)** |

### What's fine
- Speed on real data: Invoices (2,341) 0.06 s; Work entries (43,730) 0.26 s; AR 0.36 s; Create invoices 0.6 s; Billing performance and WIP about 1 s; Work review, Payment imports and Account audit about 0.05 s or less.
- The job picker for the internal client lists 12 jobs in 0.06 s; versions are collapsed.
- Working queues are normal: 145 held tracker rows, all from the last month (84 no matching client, 51 low AI confidence, 10 missing current-year job).
- Aging is true aging: 84% of the amount owed ($32,405) is over 90 days old by original statement date. Some of that is the D1/D3 items, which are not really owed.

## Recommended production order
1. Back up, and pause writers.
2. Apply 019 (rehearse first, as documented).
3. **Run `repair-mistagged-payments.js --apply`** for the reviewed set (accountant sign-off), before any lock migration.
4. Apply 020–049 (044's guard before 043).
5. Run the cutover amendment, then the legacy obligation derivation.
6. Apply 051.
7. Deploy the backend, then the frontend.
8. Verify drift 0.
9. Start the accountant list: D1 remainder, D2, D3, D7–D11.

## Part 2: what the app in production shows today

**Question (from billing).** The app is not calculating correct numbers on accounts.

**How it was checked.**
- **Which code.** Production runs `master` at 45a57e9 (2026-06-10). Its last migration, 018, is the newest one in the production database.
- **Running it.** That exact code was run against a throwaway local copy of today's production data, with a read-only session, for all 339 clients. It produced the Create invoices engine, Account audit and AR figures.
- **Comparisons.** Each result was compared with the fixed branch on the same data, and with the statements rebuilt from the raw work lines and write-offs.
- **Second check.** Each code claim below was also checked independently against the deployed source by a second model, working from code only.

**Answer: both.**
- **What each client owes today.** The production app computes it the same way as the fixed branch: 0 of 339 clients differ, and both show $38,574.50. Where that figure is wrong, the data is wrong (Part 1, above all the mis-tagged payments on clients 80, 37, 79 and 68).
- **New mistakes.** The production app is still making new mistakes that the fixed branch corrects:

| # | What billing sees | Cause in the production code | Size today | On the fixed branch |
|---|---|---|---|---|
| P1 | **The next statement is too low, and some clients get a credit statement they are not owed.** | A write-off entered on bill day, before that day's statement is finalized, is used on that statement and then **credited again on the next one**. The write-off query takes everything created on or after the last bill *date* (`invoice-service.getWriteOffsByCustomerID`, `created_at >= last bill date`). Payments are not affected. | **30 clients, $7,462.50** would be credited a second time on their next statement. For 8 of them the next statement becomes a credit; for example, one client would get −$752 instead of $0. It has already happened: $8,331.75 before September (Part 1, D2), plus 2 new cases since then (client 165: $108 on 2026-10-17; client 233: about $18 on 2026-11-17). | Fixed: the cutoff is the statement's exact timestamp. |
| P2 | **Past invoice lines show 0 hours and whole-dollar amounts that don't add up to the statement total; hours and revenue reports are off.** | Finalize rewrites every billed line through a validator that types hours, rate and amount as whole numbers (`transactionValidation.js`, `parseInt`). So 0.5 h is stored as 0, and $27.50 as $27. The statement total is worked out first, so **clients were charged the right amount**; the stored lines are what's wrong. | **Every billed line since 2024**: 5,089 lines, of which 2,814 show 0 hours with a dollar amount. That includes 555 lines on 37 clients' statements since 2026-09-23. Of 194 hourly statements since April, only 34 still match their own lines exactly, once write-offs are counted. | Fixed: finalize only stamps the invoice number on each line. The lost hours can't be recovered from the database; the uploaded trackers in S3 could rebuild them. |
| P3 | **The AR page shows less than Create invoices and Account audit.** | AR reads only the single newest statement, so it misses a second statement issued the same day. It also leaves out inactive clients. | 2 clients, **$550**: client 171 ($400, a same-day pair) and client 271 (inactive, $150). | Fixed: all three views agree. |
| P4 | **Tracker time is billed slightly low.** | Tracker time is priced in hundredths of an hour, not in the firm's 6-minute steps rounded up. | Unbilled tracker time of $85,820.75 would be **$91,366.50** in 6-minute steps: $5,545.75, or 6.5%. | Fixed for new tracker rows. Rows already stored keep their price. |

**Before the next billing run.**
- **Best.** Deploy the branch, in the order in Part 1.
- **If you bill on the current app.** Check the 30 clients' draft statements first: their bill-day write-offs will be credited again. The list (client ID, current app's next bill, fixed app's next bill) is kept on this Mac only, with the other evidence below.

## Evidence
Kept on this Mac in the session scratchpad: the dump, rehearsal logs, the 019 audit CSV, drift JSON files, anomaly-report CSVs, the production-code balances for every client (`old_app_balances.json`) and the 30-client double-credit list (`billday-double-credit-next-bill.csv`). These contain client data, so they stay out of the repository and AI services. The local copies `ds2_prod_pre_1128`, `ds2_prod_1128` and `ds2_prod_fix_1128` remain in the Docker Postgres until removed.
