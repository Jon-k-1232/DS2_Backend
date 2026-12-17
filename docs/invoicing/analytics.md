# Analytics

**H6 navigation:** Reports groups billing performance, client rates, time allocation, WIP/unbilled, job budgets, tax capacity and Account audit; all retain Super Admin access. [Route/permission and bookmark rules](../platform/workspace-navigation.md).

H5 implements definition version **2**. “Billed” now means newly issued statement charges, with corrections; work entered is its own measure. Margins use preserved labor-cost evidence. This supersedes the transaction-sum/current-rate definitions retained in earlier assessment and run reports. [Integrated design](../decisions/2026-09-26-owner-requests-2.md#6-h5--reporting-and-historical-labor-cost), [hand oracles](../scenarios/H5-honest-analytics.md), [H5 results](../decisions/2026-09-26-run-H5-results.md).

## 1. Purpose and UI

| Screen | Route | Measures |
|---|---|---|
| Billing Performance | `/reports/billing-performance`; compatibility `/reports/billing-performance` | Work, WIP, billed, applied receipts, cash, corrections, realizations, cohort margin, business totals and provenance. A cash reconciliation shows three lines beside cash received: **unused retainer cash change in period**, **unapplied cash** and the **difference**. A separate **open retainer balance** card shows the cash-funded retainer balance as of the selected As of date, not the change during the period (see [Reconciling cash received to collections](#reconciling-cash-received-to-collections)) |
| Client Rates | `/reports/client-rates` | Issued cohort hours/rates, work entered, realization, estimated/unknown cost and margins |
| Time Allocation | `/reports/time-allocation` | Actual service hours and standard work value, separately labeled net issued amounts, raw tracker categories; the API also returns [all tracked time and labor cost](#time-allocation-effort-and-labor-cost) by work type, staff, client and month |
| WIP / Unbilled | `/reports/wip-aging` | Eligible unissued work at cutoff, held/unresolved work and future work separately |
| Job Budgets | `/reports/job-budgets` | Budget consumption by billable work entered through cutoff, including WIP |
| Tax Season Capacity | `/reports/tax-capacity` | January 1–April 15 hours, current/prior year, including inactive staff |

All six screens support all businesses or one business, including inactive businesses. Work filters mean **worked for**; revenue/cash filters mean **billed by**. Billing Performance displays both in its attribution grid. The other five pages explain their basis and link to that detail. H6 retains the wider navigation/legacy redirects.

The shared customer exclusion picker is keyed by account (`ds2_analytics_exclude_ACCOUNT`). It never imports the old global key or another account's choice. Stored choices, including an explicit empty array, win over the server defaults. Defaults identify the firm's internal customers; server reporting applies only requested exclusions. Failed option loading uses that account's stored selection or none. Account changes block reporting until that account's options resolve. Screens suppress obsolete request results and retain controls after recoverable errors.

## 2. Access and writes

Every analytics route, export and rate-agreement write requires authenticated **super admin**, matched case-insensitively against the current database role. The URL account must match the session account, including for super admins. `userID` is a compatibility path parameter, not a grant of authority. Ordinary admin/manager/employee roles receive 403. No analytics permission expansion or approval workflow was introduced.

The only analytics mutation remains the customer/year rate agreement. It verifies and locks the owned customer and records the authenticated actor. Reports and CSV/PDF/ZIP downloads are read-only; they neither save financial records nor contact object storage or email. Transaction employee changes elsewhere require a reason and are audited; already-issued work remains locked. Admin-only financial corrections are governed by [H3](../ledger/invoice-corrections.md).

## 3. API reference

All paths begin `/analytics`; `A=:accountID`, `U=:userID`.

| Method | Path | Response / behavior |
|---|---|---|
| GET | `/billingPerformance/A/U` | `{status:200,billingPerformance:{version:2,period,definitions,totals,byEntity,unattributed_legacy_work,cohorts,attribution,work,events,pagination}}` |
| GET | `/billingPerformance/A/U/export` | CSV by default; `format=pdf` for PDF. Other formats 400. |
| GET | `/clientRates/A/U` | `{clientRates:{version:2,definitions,clients,years,firm},status:200}`; `yearsBack=1..15`, default 6 |
| GET | `/clientRates/A/U/export` | Customer/year CSV, including net issued, cohort hours, work entered, margin, cost basis and unknown-cost count |
| GET | `/clientWork/A/U` | `{status:200,clientWork:{version:1,period,definitions,clients,totals,detail,writeoffs,billing,unposted}}` |
| GET | `/clientWork/A/U/export` | Same filters, CSV by default or `format=pdf`. Other formats return 400. |
| GET | `/timeAllocation/A/U` | `{timeAllocation:{version:2,definitions,year,availableYears,summary,byWorkDescription,byCustomer,monthly,trackerByCategory,effort},status:200}`; [`effort` shape](#time-allocation-effort-and-labor-cost) |
| GET | `/timeAllocation/A/U/export` | Matching sections (existing customer section: top 20 by actual hours), followed by every `effort` section with hour, share, labor cost and cost basis columns |
| GET | `/wipAging/A/U` | `{wipAging:[customer due/future/held amounts, hours, aging buckets],status:200}` |
| GET | `/jobBudgets/A/U` | `{jobBudgets:[root job budget,actual,work_entered_value,wip,remaining,consumed_pct,is_complete],status:200}` |
| GET | `/taxSeasonCapacity/A/U` | `{taxSeasonCapacity:{version:2,year,current,prior,basis},status:200}`; stable user IDs and activity labels |
| GET | `/yearEndPacket/A/U` | ZIP described below; default previous year |
| GET | `/exclusions/A/U` | Active customers plus inactive default-exclusion matches, and default IDs |
| POST | `/rateAgreement/A/U` | `{customerId,year,agreedRate,notes}`; returns saved agreement; no invoice repricing |

Report query inputs: `entityId` positive ID or `all`/omitted for aggregate; `exclude` comma-separated customer IDs; `year` integer 1900–2100; optional ISO `start`, `end`, `asOf` date and `recordedThrough` UTC timestamp. `start>end`, invalid calendar dates/cutoffs, malformed entity/year or invalid yearsBack fail 400. Missing/foreign business is 404, wrong session account 403, no login 401, unexpected database/export failure 500. Empty periods/businesses are successful zero reports with null denominator-based rates. No locked/stale/double-submit states exist for these reads.

Billing Performance JSON accepts `page` (default 1) and `limit` (default 50, maximum 500). Each of `cohorts`, `attribution`, `work` and `events` returns the requested page with its own `pagination[section]` containing `page`, `limit`, `totalItems` and `totalPages`. Totals cover the full filtered period on every page. Reuse `period.recordedThrough` across page requests to keep the same knowledge cutoff. CSV, PDF and the year-end packet retain their full-period scope.

Billing Performance defaults to the requested/current calendar year, with As of the earlier of its end or today. Time Allocation and Capacity default to selected year-end; Time Allocation opens the prior year and Capacity opens the current year. WIP defaults to the billing calendar's today; job budgets are cumulative through As of. Client Rates uses a multi-year window ending in `year`; standalone UI defaults to the current year. WIP/budgets expose As of and Recorded through in their screens. Billing Performance exposes all dates. Historical service/issue/application distinctions remain in report definitions and exports.

The existing rate-agreement POST retains its legacy JSON status envelope. It validates positive integer customer, year 2000–2100, positive finite two-decimal rate at most 99,999,999.99 and same-account customer ownership. Upsert preserves original creator/time; omission of notes clears them. It has no delete/history endpoint and makes no billing or cash change.

The customer-exclusion help tooltip is informational and does not capture pointer events, so an open hint cannot block customer options. The selection stays scoped to the current account across all analytics pages.

### Client Work Report

Pass `customers=1,2,3` (1–200 distinct positive IDs) and inclusive `start` and `end` dates in YYYY-MM-DD format. Invalid selections or dates return 400. An unknown or foreign client returns 404. Every selected client appears, including internal clients and clients with no activity. The report ignores `exclude`. Optional `entityId`, `asOf` and `recordedThrough` follow Billing Performance. The cutoff is the earlier of end and As of.

Entries count posted Time and Charge rows by service date. Hours use Time Allocation’s posted effort, including tracker-backed flat Charges. Work value includes billable and nonbillable standard value. Suggested tracker assignments appear separately in unposted hours and CSV detail. Posted and unposted hours are rounded independently to hundredths and apportioned across clients. Write-offs never reduce hours or work value. Written off sums prebill concessions and bad debt by write-off date, positive for reductions. Billed uses net issued charges and effective corrections, with concessions already reflected. Business selection applies to worked-for work and billed-by financial events. Both exports include client totals, posted detail, financial events and definitions.

## 4. Definitions and reconciliation

Amounts allocate in integer cents. `total_billed` is a compatibility alias for **net_billed**, a deliberate response change in v2. Use `work_entered_value` for the old work-value concept; it includes separately identified billable and nonbillable work.

| Measure | Definition |
|---|---|
| Work entered | Posted work's standard value and actual hours by service date. Charges never invent hours. Unprocessed held tracker work is separate; source and posted copy count once. |
| WIP | Eligible billable work not represented by an issued document at As of. Future, incomplete/jobless and unresolved work are separate. Invoice links alone do not prove issuance. |
| Gross billed | Billable new charge components on unique issued parent documents by statement issue date. Drafts, balance forward and child copies contribute zero new revenue. |
| Net billed | Gross less prebill concessions, less effective credit memos/voided new charge components, plus memo reversals/replacement issues once. Bad debt is a separate measure. |
| Collected | Net receipt-backed applications by effective date, including later use of held cash and receipt-backed retainer draws. Reversals are negative. Noncash memo/retainer adjustments are separate. |
| Cash | Manual receipt headers, original standalone payment sources and original retainer deposits count once. Derived headers, allocations and transfers are not extra cash. Reversals and cash returned are separate. |
| Credits/corrections | Bad-debt write-offs, prebill concessions, memos, voids, noncash applications, held receipt and statement credit, retainer use and refunds retain explicit source kinds. |
| Billing realization | Issued cohort net charges through cutoff / standard value of that same supporting work. No positive standard denominator → null/N/A. |
| Collection realization | Net receipt-backed applications to the selected issue cohort / cohort net billed after bad-debt write-offs. No positive collectible denominator → null/N/A. Period cash divided by period bills is not used. |
| Margin | Cohort net billed less supporting actual-hours labor at stored cost rates. Unknown supporting cost makes labor total/margin null; known labor, estimated counts/amounts and unknown affected value remain visible. |

A cohort is statements issued in the selected period, with corrections and applications through As of. Period net billed can therefore differ from cohort net billed when this period corrects an earlier bill. Billing Performance labels both. Void/rebill reuses original work identity; labor and hours belong once to the surviving replacement cohort. Recurring covered effort is matched to its client/business service period and belongs to the surviving statement for that period, even when a later statement also lists the work. Fee allocation uses proportional standard value and does not count both the fee and covered standard value as denominators.

Billing Performance returns `applied_receipts`, `collectible_charges` and `unattributed` beside `collection_realization_pct` in `totals` and each `byEntity` row. The uncapped percentage is 100 × applied receipts / collectible charges. A zero or negative denominator yields `null`. Both inputs follow the selected issue cohort through **As of**. The separate `unattributed` amount is signed receipt money applied during the selected effective-date period whose original issue cohort cannot be established. Such receipts remain in period `collected`. Unlinked deposits remain in cash.

- Recorded applications split each payment by original obligation. A legacy opening manifest can also document an exact reduction against an independently issued statement. Any excess over that documented share is unattributed.
- For a legacy payment linked only to a mixed statement, cash can cover its outstanding carried balance first. Only cumulative cash beyond that balance, up to the remaining new charges, can be assigned to the statement. A $120 check on $20 carried from January and $100 new in February gives February $100 / $100, or 100%, and discloses $20 as unattributed. If the ledger documents a $20 January and $100 February split, both cohorts receive their shares.
- Bad debt follows the signed write-off applications to their original invoices. A reversal restores the same cohort’s collectible charges on its effective date. A $20 January write-off posted on February’s carrier leaves February’s $100 collectible. A legacy write-off with only a snapshot link retains its historical attribution.
- An obligation marked `legacy_unresolved` can name an old statement as an age reference. Its receipts appear in `unattributed` and its signed write-offs in `unattributed_writeoffs`, both by effective date. A bounced legacy check offsets its original allocations once. Gross cash and cash reversals continue to show the separate payment postings.

Retainer funding is consumed oldest funding event first; restored draws preserve their original cash/noncash mix; transfers preserve that mix and create no cash. These are source-derived reporting rules, not ledger rewrites.

### Reconciling cash received to collections

For example, $288,003 received less $150 reversed leaves $287,853. Of that, $287,803 was applied and $50 remained in an undrawn check-funded retainer. The cash reconciliation difference is $0.

`totals.unused_retainer_cash` is the cash-funded retainer balance at **As of**, outside both credit balances. Each `byEntity` row includes the balance belonging to that business. The reconciliation uses the **change** during the selected period, ending on the earlier of **End** and **As of**. A prior-period deposit drawn this month therefore contributes a negative movement this month. Deposits and transfers use the billing calendar day, draws use the payment date, and adjustments and refunds use the event date.

`unapplied_cash` is the signed period change in payment cash awaiting application or placement in credit, including cash-backed retainer draws. A standalone $30 check adds $30 on receipt. Applying $20 the following month subtracts $20 in that month. Manual receipt posting normally allocates the full receipt between applications and held credit. Any identifiable unallocated portion also enters this line.

The `reconciliation` object in `totals` and each `byEntity` row uses this identity in integer cents, displayed in dollars. CSV and PDF list the same legs.

```text
gross_cash_received − cash_reversed − cash_returned
  = collected
    + held_receipt_credit_movement
    + statement_credit_movement − statement_credit_noncash_movement
    + unused_retainer_cash_movement + unapplied_cash
    + net_transfers_out
    + retainer_cash_removed_by_adjustment − retainer_noncash_refunds
```

`collected` already counts only cash-backed applications, including cash applied to unresolved debt. Statement credit movement uses the change in credit at face value. Its noncash leg removes noncash grants net of uses and cancellations, including the noncash share of mixed funding. A statement credit refund reduces face value by the full cash payout. `net_transfers_out` counts cash backing that moved to another business less cash backing received by transfer. The two sides cancel across businesses. A downward retainer adjustment can consume cash backing without paying it out, and a refund can pay out more cash than the retainer's cash-backed share. The final two legs account for those amounts.

`difference` is the left side minus the right side. Zero means the reported cash reconciles. A nonzero value preserves a discrepancy in the source records for review.

## 5. Cost and business provenance

Migration `045.work_cost_snapshots.sql` adds rate, source (`recorded|estimated|unknown`), capture timestamp, actual minutes/duration source, billing-rate and standard-value snapshots to transactions and tracker rows, and a unique source tracker link. New tracker capture resolves the named/matched employee; the uploader does not determine labor cost. Manual work uses logged-for staff. Migration046 completes review corrections: actual manual minutes are captured when provided; held-review, manual-move and AI-rerun corrections update audited source minutes before posting, and a known-employee change requires a reason and captures that selected staff rate. Ordinary approval copies source cost/minutes; changing staff rates cannot rewrite prior work. Quantity-only hours are explicitly estimated even when the cost rate was recorded.

A duration edit retains the captured rate. Changing a transaction's employee before issue requires `costChangeReason` (1–2000 characters), captures the chosen employee's rate, and records the actor/reason. Issued rows and original payloads remain immutable. Missing cost is never silently represented as reliable zero. Charge-only rows have no labor cost requirement.

Historical source rows are untouched. `legacy_work_cost_estimates` captures the migration-time known rate once, explicitly estimated; unavailable rate is unknown. The sidecar has insert audit capture and update/delete/truncate guards, and appears in Audit Record. Original tracker links are accepted only when existing training provenance resolves uniquely; no matching by coincident names/dates/amounts is invented.

When Billing Performance uses a legacy estimate for a held tracker (`table_name = 'timesheet_entries'`), it rounds the captured minutes up to the ledger business’s increment, expresses the result in hours to four decimal places, then multiplies by the captured hourly rate and rounds to cents. At $75/hour, seven minutes is $15.00 with the six-minute default or $12.50 at five-minute increments. This read-time estimate yields to any captured standard value on the tracker. If either minutes or rate is missing, reporting uses the stored standard value. For posted work (`table_name = 'customer_transactions'`), reporting uses the stored quantity × unit cost even when tracker minutes imply a different value. The full-evidence Audit Record labels the original amount “Standard value stored at migration” so readers can reconcile it with the historical row.

H2's immutable `legacy_billing_scopes.reporting_entity_id/reporting_basis` supplies historical worked-for attribution. Unique tracker entity gets `legacy attribution: tracker entity`; absent/ambiguous source gets `unattributed legacy work`. Revenue remains with the issued document's billed-by business; the allocation detail shows both. Original default-business B/U/P, held credit, statements and AR are unchanged. Aggregate work equals attributed business work plus the explicit unattributed remainder.

### Time Allocation effort and labor cost

`timeAllocation.effort` answers where staff time goes and what it costs for the selected business. It needs no issued statement or revenue. It uses the report's business (worked for), year or dates, As of, Recorded through, customer exclusions and super-admin access. The older Time Allocation fields keep their meanings.

**Which work counts.** Independent manual Time entries each count once. When multiple posted Time entries reference the same tracker, directly or through a migration 045 estimate, the lowest transaction ID supplies the effort row. The report selects that row before filtering by customer, business or date. Every undeleted tracker without a posted entry contributes its own minutes and captured cost, including trackers marked processed.

**Tracker time posted as a flat Charge.** The charge itself carries no hours, so its source row counts once: the minutes captured at posting (else the source row's duration), and the cost captured on the posted entry, else on the source row, else the legacy estimates (source row first). Client, service date, work type, staff, billable flag and standard value come from the posted entry. Nothing is added when a Time entry already carries the same source. If several charges share one source, the lowest transaction ID that passes the customer exclusions carries it. These hours are in `effort` only; the older Time Allocation fields and other reports still give charges no hours.

**Billable status.** Posted Time and tracker-backed Charges use the posted line’s `is_transaction_billable` flag. Unposted tracker time has no posted billing decision and appears in `unposted_hours`. For a Kimmel Financial Advisors report, pass its worked-for business ID as `entityId`. Posted lines flagged non-billable appear in `nonbillable_hours`.

**Unposted rows.** Work type is `Unposted tracker work: <tracker category>`. Staff comes from stored identity only: the matched employee (`matched_user_id`); else, for a legacy row whose cost is an estimate, the employee that estimate priced (`staff_id`); else the tracker's recorded employee name with `user_id: null` and `is_active: null`. Today's names are never used to assign an ID, so a rename or a reused name cannot move captured cost to another person. A row with its own captured cost and no matched employee does not store whom it priced, so it stays under its recorded name, in a separate staff row from that person's identified work. The uploader never determines staff or cost. Client is the suggested client, else `Unassigned tracker work`. A suggested client is not a confirmed one; exclusions apply to it, and cannot hide a row that has none. A row with no resolved business appears only under All businesses. Legacy negative durations are included as stored, as in `summary.held_hours`.

**Cost.** Labor cost is actual minutes × the hourly cost rate captured with the work (section 5), rounded once per entry to cents, half away from zero, in exact decimal arithmetic. Today's staff rate is never used. Cost labels match Client Rates: `cost_status` is `recorded` (captured snapshot), `estimated` (historical rate or quantity-only hours) or `unknown`. If any entry in a row is unknown, `labor_cost` is `null` and `known_labor_cost` totals the rest. An empty report has zero cost and `recorded`.

The exact-cent rounding applies to `effort` only. Billing Performance and Client Rates keep their existing labor calculation, which can round an exact half cent down: one minute at $11.70 is $0.20 in `effort` and $0.19 there. The two can therefore differ by one cent per such entry.

**Response fields.**

| Field | Content |
|---|---|
| `effort.definitions` | `{scope,hours,labor_cost,unposted}` text |
| `effort.availableYears` | Years with posted time, charged tracker time or unposted tracker work for the business, newest first. The top-level `availableYears` still lists posted work only. |
| `effort.summary` | One measures object |
| `effort.byWorkType[]` | `{work_type, ...measures}` |
| `effort.byStaff[]` | `{user_id,staff,is_active, ...measures}`; `user_id` and `is_active` are `null` for unmatched tracker names |
| `effort.byClient[]` | `{customer_id,customer, ...measures}`; every client, `customer_id:null` for unassigned |
| `effort.byMonth[]` | `{year,month, ...measures}`, chronological; only months with work |
| `effort.topClientsByHours[]` | First 10 assigned clients of `byClient` |
| `effort.topWorkTypesByCost[]` | Up to 10 `byWorkType` rows by `known_labor_cost`, then duration, then name |

Measures: `hours`, `billable_hours`, `nonbillable_hours`, `unposted_hours`, `share_of_hours_pct` (of all tracked time; `null` when the total is not positive), `labor_cost`, `known_labor_cost`, `cost_status`, `estimated_cost_count`, `estimated_labor_cost`, `unknown_cost_count`, `unknown_cost_standard_value`, `standard_work_value`, `entries`. Breakdown rows are ordered longest first unless stated otherwise; ties go by name, then ID.

Shares and order use unrounded durations. Two one-minute clients each show 50% although their displayed hours are 0.02 and 0.01; a displayed hundredth can therefore differ between equal rows.

**Reconciliation.** `hours = billable_hours + nonbillable_hours + unposted_hours` on every row. Total duration is rounded to hundredths of an hour once, from integer minute units (ten-thousandths of a minute). That total is apportioned among the billable, non-billable and unposted buckets, and each bucket among a breakdown's rows (largest remainder). So each full breakdown adds exactly to the summary; the same slice can differ by 0.01 between breakdowns. Eighty minutes (70 non-billable, 10 unposted) are 1.33 hours: 1.17 and 0.16.

The older summary counts posted transaction hours and reports only unprocessed held time in `held_hours`. It rounds each measure separately (`held_hours` is 0.17 in the example). Money and counts add exactly across each full effort breakdown. Rounded shares can differ from 100% in aggregate. Top lists contain up to ten rows.

CSV effort sections carry the same measures. The staff section also has **Active Staff** (`true`, `false`, or empty for an unmatched name).

The effort calculations live in `src/endpoints/analytics/time-effort.js`. The source rows and captured costs are prepared in `reporting-model.js` and covered by `test/endpoints/analytics/time-effort.spec.js`.

## 6. Historical cutoff and exports

For a held tracker with only a legacy estimate, `recordedThrough` restores the tracker’s business ID and entity text from the audit before-image. The estimate uses **current** business assignments, aliases and increments. Changing a setting can therefore change this estimate for the same cutoff. As in the snapshot trigger, the assigned business takes precedence, followed by a unique active alias, the account default, and finally six minutes. A captured standard value takes precedence, including a stored zero.

`recordedThrough` is an explicit knowledge boundary. Mutable audited source tables rewind from their first change after that boundary; later insertions disappear and deleted/edited records use prior audited values. Immutable effective events and issuance evidence obey the same knowledge cutoff. Work uses service date; bills use statement issue date; corrections/applications use effective date. Pre-audit changes cannot be reconstructed and legacy cost/attribution remains labeled; no report claims otherwise. WIP includes then-unissued work even if it was invoiced later.

Standalone Billing Performance CSV includes totals, all business totals, unattributed work, issued cohorts, worked-for/billed-by allocations, work cost provenance and effective events. PDF contains matching headline/business totals, dates, definitions and estimate/unknown labels; detailed rows are in the companion CSV. Exports use the displayed knowledge cutoff. CSV formula-leading text is escaped while signed numeric values remain numeric.

The year-end ZIP contains:

- `client_rates_YEAR.csv`, six-year window ending in the requested year;
- `time_allocation_YEAR.csv`;
- `wip_unbilled_aging.csv` and `accounts_receivable_aging.csv` at the requested As of;
- `billing_performance_YEAR.csv` and `.pdf`;
- `reporting_basis.json` with v2 definitions, business and both cutoffs.

Reporting components use one repeatable-read snapshot. AR deliberately uses its independent reconciliation service with the same effective/knowledge cutoffs; it does not call the analytics total function. AR export is capped at 10,000 rows. ZIP failures before streaming return an error with attachment headers removed; errors after streaming terminate the response rather than presenting a complete download. No export writes ledger or storage records.

## 7. Tests and operational boundary

[H5 hand oracles](../scenarios/H5-honest-analytics.md) and `scenario-H5-analytics`, `path-matrix-H5-analytics`, `migration-H5`, reporting-model and existing analytics/identity/path-matrix specs establish definitions, refusal atomicity, cost capture, attribution and export parity. Every changed analytics screen has Jest and real-server Playwright coverage, including empty/inactive business filters and invalid/failed requests. Existing coverage is updated to assert unissued work is not billed, rather than removed. See [H5 results](../decisions/2026-09-26-run-H5-results.md) for exact acceptance counts and limitations.

Source owners: `src/endpoints/analytics/{analytics-router,analytics-service,reporting-model,reporting-export,time-effort,client-work}.js`; `src/endpoints/transactions/sharedTransactionFunctions.js`; migrations045/046; the six frontend analytics pages. **14 owned endpoint contracts**. No interest, banking, online-payment, collections, period-close or approval feature is added.

The final browser pass exposed and repaired transaction-editor initialization before shared reference lists arrived. The form waits for those lists, retains in-progress edits on later list refreshes, validates required selections and permits only one in-flight save. Jest covers delayed loading and repeat submit; Playwright covers actual employee reassignment and saved cost.

## H7 lineage and cohort corrections

When issuance creates an `issue-pending-credit/<invoice>` lot, pending payments fund the oldest debts first in payment-ID order. A $100 check applied $50 at issue records $100 cash received and $50 collected. Using the remaining $50 credit brings collections to $100. A check issued wholly as credit records zero collected until the credit is used.

Each partial use draws proportionally from the lot’s remaining cash and retainer funding. If a check bounces, collections on uses that still stand are adjusted on the withdrawal’s effective date to reflect the surviving funding. For example, a $50 use from a lot funded by a $50 check and a $50 noncash retainer draw initially records $25 collected and $25 of retainer use. When the check bounces, that invoice records a $25 reduction in collections and a $25 increase in retainer use. A later reversal of the application restores its updated funding mix.

Reporting keeps the payment slices from issuance so a void/rebill can trace each released application to its original funding. The ledger recalculates offsets for a subsequent bounce using only applications still standing. If a rebill changes those offsets, the payment share identified at issuance can differ from the share the ledger withdraws at bounce time.

A void/rebill can release a legacy pending payment or retainer draw into a statement-credit lot. Reporting follows its immutable `rebill/<void>/application/<id>` source through later applications/reversals and repeated replacements. It preserves the original cash/noncash ratio; retainer use also follows this lineage. Cumulative cent allocation and compensating reversals preserve fractional-cent conservation. Pure memo credit remains noncash, and release/reapplication creates no new cash receipt.

Fixed/recurring fee measures describe source fees supporting the surviving issue cohort. They use the same single ownership as effort/cost; a voided source and its replacement cannot each add the source fee. Actual replacement revenue still comes from the issued replacement charges. The combined oracle has 585 gross issues, 380 net billed, 290 collected, 350 gross cash, 30 returned, 40 retainer use, 125 recurring source fee, 52 labor and 328 margin. Impossible UTC clock/calendar components and unsupported year zero now return 400 across reports, credits and AR; valid year-one/leap-day timestamps and microseconds remain unchanged. [H7 oracle](../scenarios/H7-combined-lifecycle.md), [PASS5](../scenarios/RESULTS-PASS5.md).

## H9 evening deposit date correction

Explicit payment, receipt and correction dates retain their existing meaning. Retainer roots have a recorded timestamp instead of a separate deposit date; analytics converts that UTC instant to the configured billing calendar (Phoenix by default). For example, a deposit at January1 02:00 UTC belongs to December31 in Phoenix, while 07:00 UTC belongs to January1. Date-only legacy evidence is preserved as a date. UTC recorded-through boundaries remain unchanged. This fixes missing same-day gross cash after 17:00 Phoenix without changing balances, source rows or issued documents. The H7 combined lifecycle still expects $350 gross cash; H9 adds year-end boundary tests.

## H10 reporting performance

The model encodes selected evidence-sidecar/job columns with `row_to_json`, retaining the original JSON numeric/date types and every input used by reporting. Mutable financial sources and their historical audit rewind remain complete. Work is grouped by document once; Client Rates indexes the already-read rows by customer for its year comparisons. These indexes live only inside that request's prepared snapshot; there is no application or cross-request cache.

The year-end packet loads one reporting snapshot, then applies each worksheet's original period options to that prepared data. It retains the independent AR reconciliation and the same cutoffs. In H10, definitions, CSV/PDF content, cost provenance, financial events and all six public response shapes remained identical (Time Allocation has since added [`effort`](#time-allocation-effort-and-labor-cost)). Ordered reports are compared byte-for-byte against frozen pre-H10 readers for each account-1 business, all businesses and synthetic corrections/receipts/recurring activity. [H10 budgets and results](../decisions/2026-09-26-run-H10-results.md).

## Cohort corrections (2026-11)

- **Client Rates time/charges split.** A year's `time_billed` and `charges_billed` split that year's issued-cohort net (`cohort_net_billed`). A credit memo dated in a later year lowers the cohort of the statement it corrects. It is never shown as a charge in either year. `net_billed`/`total_billed` (CSV "Net Issued") remain period measures, so the memo still shows as a negative there in its own effective year. Example: a $100 time statement issued in 2024 and a $20 memo dated 2025 give 2024 time $80, charges $0. 2025 has net billed −$20, credit memos $20, charges $0. Source: `src/endpoints/analytics/analytics-service.js` (`getClientRates`).
- **Recurring covered effort.** Non-billable covered time inside a recurring service period belongs to the surviving statement that issued that period's fee, even when the work row is stamped on a later statement. The later statement no longer takes that work's hours, cost and standard value. Its own recurring fee keeps its standard value. A cohort's covered hours count only the work that cohort owns. Void/rebill still moves ownership to the replacement. Covered work is matched using the recurring occurrence's own client, business and service dates. A replacement issued by another business therefore still takes the original period's covered work. A replacement without line references inherits its original statement's resolved work, whatever order the database returns the invoices in. Source: `src/endpoints/analytics/reporting-model.js` (`prepare`).

## H8 report controls

Billing performance, WIP and Job budgets keep historical saved-through filtering under **Advanced: reproduce an earlier report**. The field is labeled **Include records saved through** and still sends the exact optional `recordedThrough` timestamp. The billing report uses **Work and cost details** for its provenance table. Definitions, calculations, date bases and export behavior are unchanged. Each report's shared help explains the distinction between work, issued revenue, applied receipts and cash.
