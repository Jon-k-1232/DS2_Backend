# Billing rules and job resolution (Phase 1 of the billing automation plan), 2026-11-28

**Owner decisions (Jon, 2026-11-28):**
1. Kimmel Financial (KFA) work is billed only for work types on a KFA billable list.
2. When a needed job is missing and the match is unambiguous, create it automatically. Otherwise hold the row with a one-click "Create and post".
3. Work types, job types and job categories each get a Billable box, so work of a non-billable type comes in unbilled automatically.

**Baseline and wider plan:** `docs/_review/billing-automation-plan-2026-11-28.md`.

## 1. Billable rules

### Schema (migration 052)
**`billability_rules`**
- Columns:
  - `rule_id serial PK`
  - `account_id int NOT NULL REFERENCES accounts`
  - `billing_entity_id int NOT NULL REFERENCES billing_entities`
  - `subject_kind text NOT NULL CHECK (subject_kind IN ('work_description','job_type','job_category'))`
  - `subject_id int NOT NULL`
  - `is_billable boolean NOT NULL`
  - `created_by_user_id int`
  - `updated_by_user_id int`
  - `created_at timestamptz DEFAULT now()`
  - `updated_at timestamptz DEFAULT now()`
- `UNIQUE (account_id, billing_entity_id, subject_kind, subject_id)`.
- A trigger checks that the subject row exists in the same account: `customer_general_work_descriptions`, `customer_job_types` or `customer_job_categories`.
- Audited: attach `ds2_capture_audit('rule_id')` and `ds2_audit_no_truncate`, as migration 043 does for its tables.

**`billing_entities.bill_unlisted_work boolean NOT NULL DEFAULT true`**
- When false, only work types with an explicit `is_billable = true` rule for that business are billed.

**`customer_job_categories.billing_entity_id int NULL REFERENCES billing_entities`**
- The business whose work may use jobs of this category. NULL means any business.
- Same-account check via trigger.

**Migration rules:** pure schema, idempotent (`IF NOT EXISTS`), safe to apply by hand in production. No data changes; starter data comes from the seed script below.

### Who decides billable
`resolveRuleBillability(db, { accountId, entityId, workDescriptionId, customerJobId })` returns `{ billable: boolean, reasons: [{ kind, id, label }] }`.

A line is **not billable** when any of these holds for business `entityId`:
- the selected client job has `customer_jobs.is_billable = false` (migration 060). This applies across the job family in every business, including businesses with no type rules. The reason is `Job: <job description> is not billable`;
- a `work_description` rule says false;
- a rule says false for the line's job type;
- a rule says false for the job type's category;
- `bill_unlisted_work = false` and the work type has no `is_billable = true` rule.

Rules only ever restrict billing. They never make a line billable that other policy made non-billable.

Other policy stays as it is:
- the client's `customers.is_billable`;
- internal clients;
- non-work rows;
- the admin regex;
- the client's history of non-billing.

### Where it applies
In `sharedTransactionFunctions.applyBillabilityPolicy`, which every create, update and cascade-edit path already calls. The rule check runs after the customer and internal checks.

- **Business:** the line's business is `scope.current()` (entity context), falling back to `fields.billing_entity_id`.
- **Forced non-billable:** if billable was requested but the rules say no, store `is_transaction_billable = false`. Return `billableBlockedBy` (the reasons) so callers can tell the user. Ingest returns the reason on the posting result and stores its kind and ID on the tracker row’s `ai_payload.billableBlockedBy`.
- **Override:** a reviewer can bill one line anyway by sending `billableOverrideReason` (a non-empty string, at most 500 characters).
  - Allowed for Admin and Super Admin only (`isAdmin(req.user)`); anyone else gets 403 "Only an admin can bill a non-billable work type."
  - The reason goes into the audit event via `set_config('app.audit_reason', …, true)` inside the same transaction.

### API
Router `src/endpoints/billingRules/billingRules-router.js`, mounted at `/billing-rules`, with `enforceAccountId`.

- `GET /billing-rules/:accountID/:userID?entityId=` (Manager and up)
  - Returns `{ entity: { billing_entity_id, name, bill_unlisted_work }, entities: [...], workDescriptions: [{ id, label, active, rule: true|false|null, effective: true|false }], jobTypes: [{ id, label, categoryId, categoryLabel, active, rule, effective }], jobCategories: [{ id, label, active, billingEntityId, rule, effective }] }`.
  - `effective` is what a new line of that type alone would get.
- `PUT /billing-rules/:accountID/:userID` (Admin)
  - Body `{ entityId, subjectKind, subjectId, isBillable: true|false|null, reason }`. `null` deletes the rule.
  - Returns only the changed row.
- `PUT /billing-rules/entity/:accountID/:userID` (Admin)
  - Body includes `entityId`, `reason` and at least one of `billUnlistedWork`, `defaultJobTypeId` or `billingIncrementMinutes`. Admin settings reads return `billing_increment_minutes` for the selected business and in the business list. See [allowed increments and examples](../platform/billing-entities.md#billing-increment).
- `PUT /billing-rules/category/:accountID/:userID` (Admin)
  - Body `{ categoryId, billingEntityId: int|null, reason }`.
- **Validation:** ids must be integers in this account; `reason` is required, 3–500 characters. Errors are 400, 403, 404 or 409 with `{ status, message }`. Nothing is written on any error.

### Starter values: `scripts/billing-rules/seed-starter-rules.js`
- **Modes:** dry-run by default and `--apply` to write. It needs explicit `DS2_ENV_FILE` and `DATABASE_NAME`, and refuses `ds2_prod` unless `--i-am-applying-to-production` is passed.
- **Proposals:**
  - **Business setting:** `bill_unlisted_work = false` for the business whose name starts with "Kimmel Financial".
  - **Category owners:**
    - Accounting → default business (James F. Kimmel & Associates);
    - Securities → Kimmel Financial;
    - Insurance → the Insurance business;
    - others NULL.
  - **Non-billable work types (default business):** types people billed less than 50% of the time before the current calendar year, with at least 5 samples. The firm's own clients (`loadInternalCustomerIds`) are excluded from the counts.
  - **Non-billable job types and work types by keyword**, for every business: PTO, sick, vacation, holiday, lunch, personal appointment, office staff meeting, staff meeting, training, professional development, time sheet, time tracker, post office, office supplies, computer maintenance.
- **Output:** a CSV of every proposal (kind, id, label, business, proposed value, evidence). Re-running it is a no-op.
- **One rule later:** `scripts/billing-rules/set-billability-rule.js --account <id> --business "<exact name>" --kind work_description|job_type|job_category --subject "<exact label>" --billable true|false|clear --reason "…" --out <file>` sets or clears one rule through the same service call as `PUT /billing-rules`, so the audit records the actor and reason. It previews by default; `--apply --actor <Admin id>` writes, and production also needs `--i-am-applying-to-production`. The report gives the rule before and after, and the effective value for a new line of that type before and after.

## 2. Job resolution (tracker ingest)

### Business guard
- A tracker row for business E may only use jobs where `customer_jobs.billing_entity_id IS NULL OR = E`, **and** the job type's category has `billing_entity_id IS NULL OR = E`.
- Filter `effectivePatterns.parentJobs` (and the history picks) by this before any step of `_findCustomerJobId`.
- With the starter owners, KFA work can never land on a tax-return job again.

### No more guessing
- Remove step 4, "most recent active parent". When steps 0–3 find nothing, run **roll-forward creation**, then hold.

### Roll-forward creation (unambiguous only)
- **Year-specific job types:** a job type is year-specific when its description starts with a 4-digit year.
- **Family key:** the description without the year, lowercased, with the words `tax`, `income`, `return` and `returns` removed and whitespace collapsed. For example, "2024 Partnership Tax Return" and "2025 Partnership Return" both become "partnership".
- **Target year:** the year named in the notes. Otherwise, for tax-return families, the transaction year minus 1. This is the owner priority rule: in calendar 2026 the default tax year is 2025.
- **Create the job only when all of these hold:**
  - the client already has jobs in exactly one year-specific family within the allowed business (or the work is plainly that family);
  - exactly one active job type exists for that family and target year, in an allowed category;
  - the client has no open parent job of that type.
- **How it is created:**
  - Use the same service path as manual job creation (ledger lock, job version semantics).
  - Notes: `Created automatically from tracker row #<id>`.
  - Audit reason: `auto-created for tracker row #<id>`.
  - Then post to the new job.
- **Concurrency:** two concurrent rows for the same client and type must create one job. Re-check under the customer lock and reuse an existing job.
- This also covers the existing `missing_current_year_job` hold: when the roll-forward is unambiguous, create the job instead of holding.

### Otherwise hold
- Hold reason `no_matching_job`, with `hold_detail`:
  - `{ reason, requested_tax_year?, suggestions: [{ job_type_id, label, why }] }`;
  - at most 3 suggestions: allowed-category job types ranked by roll-forward family, then word overlap with the notes.

### Business default job type (migration 055, added 2026-11-28 night)

**Why.** The replay below showed that Kimmel Financial work has no job to go to: no client has a Kimmel Financial engagement job. Without a default, about 2,400 lines a year would wait in Work review.

**What it does.**
- Each business can name a **Default job type** (Billing businesses page; Admin, with a reason).
- When a tracker line's business has **no job at all** for the client (open or completed), and the roll-forward above finds nothing unambiguous, a job of that type is created and the line posted. Both are recorded in the account history.
- Later lines go to that job, because it is then the business's only job for the client.

**When it does not apply.**
- The business is inactive.
- The type is inactive or now owned by another business.
- The client already has any job of that business.
- No default is set.

In each of these cases the line holds as before.

**Status.** Unset everywhere, so behavior is unchanged until Jon or the billing person picks a type (see the replay report).

### One-click create and post
- `POST /billing-review/create-job-and-post/:timesheetEntryID/:accountID/:userID`, Manager and up.
- Body `{ jobTypeId }`.
- It:
  1. validates that the entry is held and in this account;
  2. checks that the job type is allowed for the entry's business;
  3. creates the job, or reuses an open one of that type;
  4. reprocesses the entry with `customer_job_id` overridden, the same as `reprocess-with-overrides`.
- Idempotent per entry (`Idempotency-Key`).

## 3. Screens
- **The three lists** (Work types, Job types, Job categories):
  - a business selector above the grid (default business first);
  - a **Billable** checkbox column for the selected business;
  - changing it asks for a short reason and calls `PUT /billing-rules`;
  - a cleared rule shows the inherited value.
- **Job categories** also get a "Business" column (any business, or one), set through `PUT /billing-rules/category`.
- **Business settings** get "Bill work types that aren't checked" (`bill_unlisted_work`).
- **Manual entry:** when the server answers that billable was blocked, show "Not billable: <reason>". Admins get "Bill anyway…", which asks for a reason and sends `billableOverrideReason`.
  - Bill anyway re-sends the **saved** line (the server's values, not the submitted ones) and never re-sends minutes. With the same quantity the database keeps the saved duration and its source (trigger `ds2_work_cost_snapshot`). Re-sending the stored minutes would relabel them "entered actual" and is refused for a line whose duration was estimated from a quarter-hour quantity (1.25 h is 75 min, which rounds to 1.3 h).
- **Work review:** a `no_matching_job` hold shows its suggestions, each with a "Create <job> and post" button.
- **Page help:** update `src/help/pageHelp.js` and mirror the change in `docs/platform/page-help.md`.

## 4. Constraints
- **AI:** none of this calls an AI model. The later judge model must use Bedrock only (no external AI providers), with PII-redacted notes.
- **Data:** test with dummy data on local databases only. Never touch production or account 1 on shared databases.
- **Writes:** keep the existing write paths (entity context, audit context, ledger locks). Save responses return only what changed. The login payload must not grow.
- **Tests:** unit tests for the resolver, policy and override; job-resolution unit tests for family keys, target year and ambiguity; integration specs in the `_path-matrix` style for the routes, refusals and "no writes on refusal".
