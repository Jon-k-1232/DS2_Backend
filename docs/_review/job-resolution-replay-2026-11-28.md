# Job resolution replay on the production copy (2026-11-28)

Trello #39 asks for an accuracy check before the new job resolution is switched on. This replay is that check.

**Method.**
- **Data:** every 2026 tracker-sourced time line on the local copy of production (`ds2_prod_1128`), excluding the firm's own clients 5 and 6. That is 5,737 lines for 265 clients.
- **Old logic:** branch HEAD `213a5b1`, the closest-job guess.
- **New logic:** Phase 1. Business guard, roll-forward creation and holds, plus the business default job type.
- **Score:** the job each line is on today.
- **Safety:** read-only, no AI calls. Script: `scratchpad tools/replay-jobs.js` (not committed).

**Caveats.**
- **No real ground truth.** Production has 32 reviewer corrections in total, none linked to a tracker row. So "today's job" is mostly whatever the old logic picked, and the old logic's score is circular.
- **Today's jobs.** Both versions see today's jobs, including ones created after the work was entered.

## Results

| | Old | New, no defaults | New, KFA default = Investment Account Review |
|---|---|---|---|
| Same job as today | 5,418 (94%) | 2,841 (50%) | 2,841 (50%) |
| Different existing job | 172 | 158 | 158 |
| Would create a job | 0 | 58 | 2,449 |
| Held for review | 147 | 2,680 (47%) | 289 (5%) |

## By business

**Kimmel Financial (2,401 lines).**
- The old logic put almost all of them on the clients' tax-return jobs. That is defect #35.
- The new logic holds them, because none of these clients has a Kimmel Financial job (13 exist, for 2 clients).
- With a business default job type, they post to a Kimmel Financial job instead. They are not billable anyway: Kimmel Financial bills only checked work types, and none are checked.

**Default business (3,330 lines).**
- 85% get the same job as today.
- About 250 more lines are held. Most follow owner rules:
  - payroll or monthly notes for a client with no monthly job (the rule says never a tax return);
  - two or more job families with no way to choose.
- 24 fewer lines go to a different existing job.

**The 58 "would create a job" cases.** Most follow the tax-year rule: the year named in the notes, otherwise 2025 for 2026 work. For example, notes saying "2023 return" would create the 2023 return, while the old logic posted them to the 2025 job. About 5 are a genuinely wrong kind of job, for example a Fiduciary Return for 1099 work.

## Decision needed (Jon)

**Pick the Kimmel Financial default job type** before Phase 1 goes live, on Billing businesses > Kimmel Financial > Default job type. The Securities category has 33 active types that look like kinds of work, not engagements, so there is no obvious choice.

**Options:**
- "Investment Account Review" (measured above).
- "Financial Planning".
- A new single type such as "Advisory Services".

**Recommendation:** a new single type, "Advisory Services". Work types (Buy Stock, Compliance, Research) then stay as work descriptions, and each client gets one Kimmel Financial job.
