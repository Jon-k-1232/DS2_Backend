# Judge model for tracker auto-decisions, and Work review grouped with bulk actions (Phase 2), 2026-11-28

**Goal (Jon):**
- Automate accurately, with a judge model involved.
- Cut the billing person's time to real exceptions.

Plan: `docs/_review/billing-automation-plan-2026-11-28.md`. Trello #42. This builds on Phase 1 (`2026-11-28-billing-rules-and-job-resolution.md`).

## 1. Judge (Bedrock only)
- **Where:** in the tracker ingest (`auto-ingest-orchestrator.js`). It runs after the client match, the work-type suggestion, job resolution (including roll-forward creation) and the billability decision, and before `_autoInsertEntry` commits.
- **Model: an independent judge from a different model family, one tier up, still on Bedrock** (Jon, 2026-11-28).
  - The proposer is Claude (Haiku, escalating to Sonnet), so the judge is an OpenAI model on Bedrock.
  - Env `BEDROCK_MODEL_TIMETRACKER_JUDGE`, default `us.openai.gpt-6.2-astra`.
  - Env `BEDROCK_MODEL_TIMETRACKER_JUDGE_FALLBACK`, default `us.openai.gpt-6.2-sol`. Use it whenever the primary judge errors or is throttled. **Never gpt-oss** (Jon, 2026-11-28).
  - **Checked 2026-11-28:** Jon accepted the OpenAI terms. `us.openai.gpt-6.2-astra` and `us.openai.gpt-6.2-sol` answer through Converse in us-west-2.
  - Read the **text** content block, not `content[0]`: some Bedrock models return a reasoning block first.
  - **Do not send `temperature`.** Claude 5.5 and GPT-6.2 on Bedrock reject it: "temperature is deprecated for this model" (tested 2026-11-28). The existing wrapper always sends `temperature: 0`, so upgrading the proposer models needs that fixed first.
  - At startup, refuse a judge from the same provider as the proposer. Log a warning, and run shadow mode only.
  - Call it through the model-agnostic **Bedrock Converse API** (the existing `invokeBedrockClaude` speaks the Anthropic message format). Keep the same cost logging, rate limit and `ai_call_log` row, and add per-model prices to `bedrock/cost.js`.
  - Inject the invoker for tests, as `categoryInference.js` does with `bedrockInvoker`.
  - **No AI provider outside Bedrock, ever.** Gemini is not on Bedrock (only Google's open Gemma models are), so it is not an option for app data.
- **Input:** PII-redacted only, using the existing `redactRowForAi` / `piiRedactor`. No client or employee names; the client is "the client".
  - redacted notes;
  - minutes;
  - the tracker category;
  - the employee's business (name of our business);
  - the proposed work type label;
  - the proposed job type label, plus whether the job is existing or auto-created;
  - the proposed billable flag, with the rule reasons from `resolveRuleBillability` and the history billable rate for that work type;
  - the source of each decision (exact match, canonical match, AI, history, roll-forward, year rule, monthly rule);
  - a short history summary for this client: top 5 work type → job type counts and billable rates.
- **Output:** strict JSON, validated; one retry on invalid JSON, then treat as `unsure`.
  - `{ "verdict": "agree"|"disagree"|"unsure", "fields": { "customer": "ok|wrong|unsure", "job": "ok|wrong|unsure", "work_type": "ok|wrong|unsure", "billable": "ok|wrong|unsure" }, "reason": "<=200 chars, no names", "suggested": { "billable"?: boolean, "job_type_label"?: string, "work_type_label"?: string } }`.
- **Modes,** env `TIME_TRACKER_JUDGE`:
  - `off`: the default, and what tests and local runs use unless set.
  - `shadow`: call the judge, store the verdict in `timesheet_entries.ai_payload.judge` (`{ verdict, fields, reason, suggested, model, cost_usd, at }`) and in the suggestion row, and **do not change the outcome**.
  - `enforce`: `agree` → auto-insert. `disagree` or `unsure` → hold with the new reason `judge_disagreed` and `hold_detail { fields, reason, suggested }`. Nothing is inserted.
- **Failures:** a Bedrock error, throttling or timeout:
  - in `enforce`, holds with `judge_unavailable`;
  - in `shadow`, just records the error.
  - Never auto-insert in `enforce` without an `agree`.
- **Accuracy script:** `scripts/judge/measure-judge.js`.
  - Explicit env/db, refuses `ds2_prod`, dry-run by default.
  - Replays a sample of processed tracker rows from a local copy, with the judge in shadow mode. It compares the judge's field verdicts with the final reviewer-corrected values (`ai_reviewer_corrections` and the current transaction) and prints precision and recall per field and per business.
  - It makes real Bedrock calls only with `--live` and prints the estimated cost first. Without `--live`, a stub invoker returns `unsure`.

## 2. Work review grouped by reason, with bulk actions
- **`GET /billing-review/held-groups/:accountID/:userID?entityId=`** (Manager and up)
  - Groups held entries by (hold reason, suggested action key).
  - Returns `[{ key, holdReason, label, count, minutes, amountEstimate, entryIds (max 200), suggestedAction: { type, payload, label } }]`.
  - Action types:
    - `create_job_and_post` (payload `{ jobTypeId }`, from `no_matching_job` suggestions);
    - `post_not_billable` (judge or rule says not billable);
    - `post_as_suggested` (for `judge_disagreed` where the judge's suggestion maps to concrete ids);
    - `assign_client`, which stays manual: no bulk, it opens the existing dialog.
- **`POST /billing-review/bulk/:accountID/:userID`** (Manager and up, Idempotency-Key)
  - Body `{ action, entryIds: [...max 200], payload, reason }`.
  - Runs each entry in its own transaction through the existing reprocess-with-overrides / create-job-and-post paths. It returns per-entry results `{ entryId, ok, message, transactionId? }`.
  - Partial success is allowed and reported. Refusals write nothing for that entry.
  - Requires a reason (3–500 characters), recorded as the audit reason.
- **Frontend** (Work review): a "Grouped" view listing groups with count, hours and the suggested action button ("Create '2025 Personal Tax Return' for these 6 and post", "Post these 40 as not billable"). It has a confirm dialog with a reason, and shows the per-entry results after.

## 3. Re-check unbilled lines against the billing rules (Phase 1 follow-up)
- **`POST /billing-rules/recheck/:accountID/:userID`** (Admin)
  - Body `{ entityId?, dryRun: true|false, reason }`.
  - **Dry run:** lists unbilled billable lines (`customer_invoice_id IS NULL`, `is_transaction_billable`) that the rules now say are not billable, or that sit on a job not allowed for their business. Each row: `{ transactionId, customerId, date, amount, reasons }`.
  - **Apply:** sets each line not billable through the normal update path (`applyBillabilityPolicy`), with the reason. Wrong-business jobs are listed only, never changed automatically.
- **Frontend:** a "Re-check unbilled work" button on the billing rules screens (admin) shows the dry-run table, then confirms.

## Constraints
- Dummy data only; never production.
- Tests stub Bedrock.
- Existing behavior is unchanged with `TIME_TRACKER_JUDGE=off`.
- Keep the login payload and list payloads small.
