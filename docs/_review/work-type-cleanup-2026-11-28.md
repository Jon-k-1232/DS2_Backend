# Work-type cleanup: report and recommendations (2026-11-28)

Trello #53. The model test (#50) showed every model topping out around 50% when it picks the work type from the notes alone, because the labels overlap. This report comes from the local copy of production. It is read-only, and lists work-type names and counts only.

**Regenerate it with:**

```bash
DS2_ENV_FILE=.env.local DATABASE_NAME=<copy> INTERNAL_CUSTOMER_IDS=5,6 node scripts/billing-rules/work-type-report.js --account 1 --since 2025-01-01 --out <file>
```

## Recommendations (for Jon and the billing person to decide)

1. **Merge exact or near duplicates:**
   - Quickbooks #20 and #33;
   - Time tracker update #42 and Time sheet update #43;
   - Record Trades #10 into Record Stock Trades #26.
2. **Take job types out of the work-type list.** These are jobs, not kinds of work. Their work already belongs under Tax Return Preparation and Tax Projection:
   - 2025 Personal, Corporate, Partnership and Fiduciary Return (#46–#49);
   - Charitable Remainder 2023 F 1041 (#31);
   - 2026 Tax Projection (#41).
3. **Deactivate the personal-time types**, now refused at upload: Lunch #6, Personal Appointment #24, Sick Day #50, Vacation Day #51.
4. **Deactivate the never-used type:** Quickbooks Online Conversion #38.
5. **Write a one-line "Use for…" definition for the confusing groups.** The definitions then go into the categorization prompt and the upload check:
   - Administrative #2 is a catch-all. The same note text appears under it and ten other types: Tax Return Preparation, Securities Paperwork, Staff Meeting, Email, Scanning, Filing, Workflow, Training, the time-sheet types and Analysis.
   - Phone Call #36 vs Teleconference #14: vocabulary overlap 0.71. Merge, or define.
   - Disbursement #15 vs Advisory Acct Withdrawal #45: overlap 0.77.
   - Client Meeting #7 vs Staff Meeting #8: overlap 0.58.
6. **Billable boxes,** from the billable share to clients below:
   - Staff Meeting 87%, Training 85% and Administrative 70% were billed to clients. That is the over-billing in #36, and the billable boxes (#38) settle it.
   - Workflow (0%) and Assisting Client In Person (33%) are mostly not billed, so they are candidates to uncheck.

After the merge, re-run the model test (#50) to measure the gain.

---

**Generated report.** Read-only. "Recent" means work dated on or after 2025-01-01. Names and counts only. "Billable share" leaves out the firm's own 2 internal client(s). "Last used" can be in the future where a line has a mistyped date.

## Pairs people use interchangeably (26)

Each pair is a candidate to merge, or to separate with a clear definition. "Same note text" counts distinct note texts filed under both types. "Vocabulary overlap" is the cosine similarity of the words used in notes (1.0 means identical).

| Work type A | Recent | Work type B | Recent | Same note text | Vocabulary overlap |
|---|---|---|---|---|---|
| Administrative (#2) | 8539 | Tax Return Preparation (#19) | 5404 | 27 | 0.43 |
| Administrative (#2) | 8539 | Securities Paperwork (#21) | 4206 | 23 | 0.22 |
| Administrative (#2) | 8539 | Staff Meeting (#8) | 3895 | 17 | 0.37 |
| Administrative (#2) | 8539 | Email (#5) | 1377 | 16 | 0.45 |
| Administrative (#2) | 8539 | Time tracker update (#42) | 297 | 15 | 0.28 |
| Administrative (#2) | 8539 | Scanning (#3) | 490 | 13 | 0.22 |
| Administrative (#2) | 8539 | Time sheet update (#43) | 155 | 12 | 0.28 |
| Administrative (#2) | 8539 | Workflow (#27) | 247 | 11 | 0.30 |
| Administrative (#2) | 8539 | Training (#17) | 2095 | 10 | 0.36 |
| Scanning (#3) | 490 | Tax Return Preparation (#19) | 5404 | 9 | 0.25 |
| Administrative (#2) | 8539 | Filing (#9) | 316 | 9 | 0.15 |
| Tax Return Preparation (#19) | 5404 | Monthly Services (#22) | 675 | 8 | 0.21 |
| Time tracker update (#42) | 297 | Time sheet update (#43) | 155 | 6 | 0.58 |
| Staff Meeting (#8) | 3895 | Training (#17) | 2095 | 6 | 0.43 |
| Filing (#9) | 316 | Securities Paperwork (#21) | 4206 | 6 | 0.31 |
| Administrative (#2) | 8539 | Analysis (#32) | 203 | 6 | 0.19 |
| Stock Analysis (#25) | 151 | Record Stock Trades (#26) | 17 | 6 | — |
| Client Meeting (#7) | 371 | Staff Meeting (#8) | 3895 | 5 | 0.58 |
| Administrative (#2) | 8539 | Create tax forms (#28) | 162 | 5 | 0.35 |
| Staff Meeting (#8) | 3895 | Tax Return Preparation (#19) | 5404 | 5 | 0.26 |
| Investment Account Review (#13) | 712 | Securities Paperwork (#21) | 4206 | 5 | 0.16 |
| Staff Meeting (#8) | 3895 | Securities Paperwork (#21) | 4206 | 5 | 0.12 |
| Administrative (#2) | 8539 | Investment Account Review (#13) | 712 | 5 | 0.11 |
| Securities Paperwork (#21) | 4206 | Stock Analysis (#25) | 151 | 5 | 0.02 |
| Teleconference (#14) | 884 | Phone Call (#36) | 3564 | 3 | 0.71 |
| Disbursement (#15) | 45 | Advisory Acct Withdrawal (#45) | 70 | 0 | 0.77 |

## Near-duplicate names (7)

| Work type A | Uses | Work type B | Uses | Same words |
|---|---|---|---|---|
| 2025 Corporate Tax Return (#47) | 1 | 2025 Partnership Tax Return (#48) | 2 |  |
| 2025 Corporate Tax Return (#47) | 1 | 2025 Personal Tax Return (#46) | 19 |  |
| 2025 Partnership Tax Return (#48) | 2 | 2025 Personal Tax Return (#46) | 19 |  |
| 2026 Tax Projection (#41) | 0 | Tax Projection (#23) | 138 |  |
| Billing (#4) | 690 | Filing (#9) | 397 |  |
| Quickbooks (#20) | 23 | Quickbooks (#33) | 41 | yes |
| Record Stock Trades (#26) | 19 | Record Trades (#10) | 2 |  |

## All work types (51)

| Work type | Active | Uses (all time) | Recent | Billable share | Last used |
|---|---|---|---|---|---|
| Administrative (#2) | yes | 10777 | 8539 | 70% | 2058-08-11 |
| Tax Return Preparation (#19) | yes | 6141 | 5404 | 77% | 2027-03-23 |
| Securities Paperwork (#21) | yes | 4391 | 4206 | 100% | 2026-11-25 |
| Staff Meeting (#8) | yes | 4430 | 3895 | 87% | 2029-08-28 |
| Phone Call (#36) | yes | 3602 | 3564 | 83% | 2029-08-28 |
| Training (#17) | yes | 2587 | 2095 | 85% | 2027-03-23 |
| Email (#5) | yes | 1674 | 1377 | 73% | 2026-11-25 |
| Teleconference (#14) | yes | 1840 | 884 | 96% | 2026-11-19 |
| Investment Account Review (#13) | yes | 838 | 712 | 100% | 2026-11-20 |
| Monthly Services (#22) | yes | 870 | 675 | 100% | 2026-11-25 |
| Indices Report (#16) | yes | 733 | 541 | 100% | 2026-11-20 |
| Billing (#4) | yes | 690 | 507 | 51% | 2027-03-23 |
| IT  (#30) | yes | 566 | 499 | 100% | 2026-11-25 |
| Scanning (#3) | yes | 652 | 490 | 85% | 2029-08-28 |
| Assisting Client In Person (#37) | yes | 518 | 478 | 33% | 2026-11-16 |
| Client Meeting (#7) | yes | 474 | 371 | 87% | 2026-11-25 |
| Filing (#9) | yes | 397 | 316 | 97% | 2026-11-18 |
| Interview (#1) | yes | 305 | 297 | — | 2026-11-18 |
| Time tracker update (#42) | yes | 297 | 297 | — | 2026-11-20 |
| Workflow (#27) | yes | 292 | 247 | 0% | 2026-10-22 |
| Analysis (#32) | yes | 226 | 203 | 100% | 2026-04-28 |
| Create tax forms (#28) | yes | 187 | 162 | 96% | 2026-10-28 |
| Time sheet update (#43) | yes | 155 | 155 | — | 2027-03-23 |
| Stock Analysis (#25) | yes | 168 | 151 | 100% | 2026-09-03 |
| Sell Stock (#12) | yes | 136 | 114 | — | 2026-10-13 |
| Tax Projection (#23) | yes | 138 | 108 | 98% | 2026-11-18 |
| Buy Stock (#11) | yes | 95 | 78 | — | 2026-10-07 |
| Payroll Tax Reports (#29) | yes | 81 | 77 | 99% | 2026-11-25 |
| Personal Appointment (#24) | yes | 76 | 73 | 100% | 2026-11-16 |
| Advisory Acct Withdrawal (#45) | yes | 70 | 70 | 100% | 2026-11-20 |
| Professional Development (#34) | yes | 80 | 58 | — | 2026-09-07 |
| Disbursement (#15) | yes | 54 | 45 | 100% | 2026-09-16 |
| Quickbooks (#33) | yes | 41 | 24 | 100% | 2026-01-20 |
| Lunch (#6) | yes | 23 | 23 | 100% | 2026-11-17 |
| 2025 Personal Tax Return (#46) | yes | 19 | 19 | 100% | 2026-11-02 |
| Record Stock Trades (#26) | yes | 19 | 17 | — | 2026-06-30 |
| Quickbooks (#20) | yes | 23 | 15 | 100% | 2026-11-25 |
| Advisory Acct Deposit (#44) | yes | 15 | 15 | — | 2026-08-26 |
| Order/fill supplies (#40) | yes | 14 | 14 | — | 2026-10-05 |
| Financial Planning (#35) | yes | 11 | 9 | 100% | 2026-10-19 |
| Post office  (#39) | yes | 8 | 8 | — | 2026-10-08 |
| Time Share Rentals (#18) | yes | 15 | 7 | 100% | 2025-12-11 |
| Sick Day (#50) | yes | 5 | 5 | 100% | 2026-10-22 |
| Vacation Day (#51) | yes | 3 | 3 | — | 2026-09-25 |
| 2025 Partnership Tax Return (#48) | yes | 2 | 2 | 100% | 2026-08-31 |
| Record Trades (#10) | yes | 2 | 1 | — | 2026-04-13 |
| 2025 Corporate Tax Return (#47) | yes | 1 | 1 | 100% | 2026-11-15 |
| 2025 Fiduciary Return  (#49) | yes | 1 | 1 | 100% | 2026-04-03 |
| Charitable Remainder 2023 F 1041 (#31) | yes | 2 | 0 | 100% | 2024-02-25 |
| 2026 Tax Projection (#41) | yes | 0 | 0 | — | never |
| Quickbooks Online Conversion (#38) | yes | 0 | 0 | — | never |
