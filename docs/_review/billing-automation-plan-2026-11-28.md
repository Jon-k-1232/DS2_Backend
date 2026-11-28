# Accurate billing automation: baseline and plan (2026-11-28)

**Goal (Jon).** Billing as automated as possible, and accurate.
- **The main human task today** is keying tracker work correctly. That means the right job and category for the client, creating the job when it doesn't exist, and billing only what is billable.
- **The billing person's time** should shrink to reviewing exceptions.
- **Auditing a client** should show, for any amount that is off: what happened, why, and the suggested fix.
- **Bad data must not spread** from one wrong row into balances and later statements.

Measured on a local, read-only copy of production. It covers 2026 tracker lines that became transactions, excluding the firm's own clients 5 and 6. Clients are referred to by ID only.

## Baseline: what the production ingest does today

**1. Kimmel Financial (KFA) work is billed to clients.**
- 2,401 KFA lines in 2026; 2,384 (99%) are billable, $25,758 in total.
- "Securities Paperwork": 2,048 lines, $9,760.75, posted to tax-return jobs such as "2025 Personal Tax Return".
- Also billed: "Sick Day" ($762.50), "Personal Appointment" ($417.50) and "Staff Meeting" ($1,391.50).
- $4,178 of KFA work has already been invoiced.

**2. The ingest bills far more than people did.** Share of time lines marked billable:

| Work description | Keyed by people (before 2026) | AI ingest (2026) |
|---|---|---|
| Phone Call | 25% | 88% |
| Training | 13% | 95% |
| Staff Meeting | 40% | 91% |
| Billing | 14% | 55% |
| Email | 50% | 75% |
| Client Meeting | 70% | 92% |
| Tax Return Preparation | 60% | 86% |
| Securities Paperwork, Investment Account Review, Advisory Acct Withdrawal, Disbursement (KFA) | not used | 100% |

**3. Tax business (JFK&A, 3,334 lines).**
- 86 non-work lines billed ($3,378.50): sick days, personal appointments, staff meetings, training.
- 101 lines on a job for a different year than the year in the notes.
- 16 non-tax lines on a tax-return job ($2,164.25).

**4. Why the wrong job.** When nothing matches, the job picker falls back to the client's most recently created open job (`auto-ingest-orchestrator.js`, step 4). That is the "closest job even if there's no match." No job is ever created automatically.

## What the fixed branch already covers
- **Holds for a reviewer** instead of guessing in two cases: a tax year named in the notes with no job for that year, and monthly or payroll work for a client with no monthly job.
- **Skips non-work rows**, and makes internal clients non-billable.
- **Uses billing history:** a work type the client was rarely billed for comes in as non-billable.
- **Bills tracker time** in 6-minute steps.
- **Fixes the production billing defects:** double-credited bill-day write-offs, truncated lines and the AR gaps (Trello #33).

The branch has no billing rule per business, no editable non-billable list, no job creation, no second-opinion check and no "explain this balance" view.

## Plan

### Phase 0: deploy the branch
Rollout order in `prod-data-check-2026-11-28.md`. This stops the new damage (Trello #33) and brings in the holds above.

### Phase 1: rules before AI, and no guessing
- **Billing rules page** (owner or admin edits; every change goes to the audit ledger):
  - **Default billability per business.** For example, KFA work is non-billable unless the work type is on its billable list. The rule depends on decision 1 below.
  - **Non-billable work list:** work descriptions plus note keywords. Starter list taken from history: work types people billed less than half the time (Phone Call, Training, Staff Meeting, Billing), plus non-work (sick, vacation, personal appointment, holiday, lunch). The billing person confirms it.
  - **Category → job type map,** for example "Tax Return Preparation" for an individual → "<year> Personal Tax Return".
- **Job resolution:**
  - Use the map and the tax year.
  - If the job is missing and the map gives exactly one answer, create it automatically (depends on decision 2). Otherwise hold with a one-click "Create <job> and post" suggestion.
  - Remove the most-recent-job fallback.
- **Re-check 2026 lines.** Run the rules over existing 2026 lines and produce a suspect list.
  - Unbilled suspects can be corrected in bulk.
  - Billed suspects go to a decision list, fixed through credit memos or void-and-rebill (both on the branch, both audited).

### Phase 2: a judge model, and fewer touches
- **Proposer and judge.** The current model (Bedrock Haiku) proposes the client, job, category and billability. A second Bedrock model (Sonnet) judges the proposal against the rules and the client's history, using PII-redacted notes.
- **When it auto-posts.** Only when rules, proposer and judge agree. Otherwise the row is held with both reasons and a suggested action.
- **Feedback loop.** Every reviewer correction is fed back (`ai_reviewer_corrections`). Accuracy is measured per field and per business on the production copy before any threshold is loosened.
- **Work review grouped by reason, with bulk actions.** For example: "Mark these 40 KFA Securities Paperwork lines non-billable", or "Create '2025 Personal Tax Return' for these 6 clients and post".

### Phase 3: explain every number, and stop the dominoes
- **Pre-bill check on Create invoices.** For each client, flags with the fix next to them:
  - billed non-work;
  - wrong-year job;
  - KFA work billed;
  - double credit;
  - a payment filed against an older statement.
- **Account explainer.** A walk through the client's statements in plain words, for example: "Balance $X. On 10/17 a $108 write-off was credited a second time. Suggested fix: credit memo reversal." It includes the guarded fix button, recorded in the account history.
- **Domino guard.** After every financial write, re-check that client's invariants:
  - all three views agree;
  - no line sits on another business's job;
  - every line has a source.
  
  A failed check refuses or quarantines the change. A nightly drift check sends an alert.

### Also requested (Jon, 2026-11-28)
- **Internal (non-billable) time.**
  - Today: non-billable time is billed to the firm's own clients and written off every month.
  - On the branch: that time comes in non-billable automatically, and Create invoices leaves the firm's clients out (#31). So the monthly write-off routine is no longer needed.
  - Open question (Trello #44): leave the firm clients' historical balances as they are, or zero them with one audited adjustment.
- **Bill a set period (Trello #41).**
  - Each statement gets a **"work through" date** and no start date. A statement always takes every unbilled line dated on or before that date, so a gap (for example July 1–14) can't happen.
  - **"Prepare for approval"** freezes the exact lines, and later entries go to the next statement. "Send" issues exactly what was approved.
  - **Late work** (dated before the last through date, entered after it) is flagged on Create invoices and shown on the statement with its original dates. Lines older than 60 days get an alert.
  - **One-off bills** use the same flow for a single client.

## Decisions (Jon, 2026-11-28)
1. **Kimmel Financial:** billed only for work types on a KFA billable list.
2. **Missing jobs:** create automatically when the match is unambiguous; otherwise hold with one-click "Create and post".
3. **Billable list:** a Billable box on the work types, job types and job categories lists. Non-billable types come in unbilled automatically. Starter values come from history, and the billing person confirms them.

Trello: #34–#46 (risk, defects, Ready to Pull features, Idea phases, the open question, the Blocked deploy, and the production-state note).
