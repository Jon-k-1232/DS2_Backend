# DS2 AI monitoring

The **DS2-AI** CloudWatch dashboard shows event volume and latency for the AWS region. Alarms notify the confirmed SNS subscriber. Use the Admin endpoints to identify the affected account, business, model, feature and rows. Keep investigation notes in the authorized billing review system. Record opaque IDs and reason codes in incident summaries.

## Trace a number to its source

Use an authenticated Admin or Super Admin session for the account in the URL. The date range is inclusive, defaults to the last 30 UTC calendar days including today and accepts up to 92 days.

```text
GET /ai-monitoring/summary/:accountID/:userID?from=2026-11-01&to=2026-11-28
GET /ai-monitoring/rows/:accountID/:userID?metric=held&day=2026-11-28&reason=judge_disagreed&entityId=4
GET /ai-monitoring/rows/:accountID/:userID?metric=corrections&day=2026-11-28&reason=customer_job_id
GET /ai-monitoring/rows/:accountID/:userID?metric=errors&day=2026-11-28&feature=tracker_judge
```

The summary includes daily and period totals, each with a business breakdown. Omit `entityId` for all businesses. Use a positive business ID or `unassigned` to reproduce a single bucket. A call without a linked tracker has no business attribution. Use a day or the same `from` and `to` on the rows endpoint. It returns at most 200 IDs, sorted by ID. Narrow the interval, business or reason when the count exceeds the cap.

Each total, day and business bucket also carries these counts. They have no drill-down metric.

| Field | Meaning |
| --- | --- |
| `providerCalls.bedrock`, `providerCalls.local` | `ai_call_log` rows per provider. Bedrock includes calls the guard refused, which were never sent. |
| `local.calls`, `local.succeeded`, `local.failed` | On-prem calls. Success is status `ok`; every other status, including `disabled`, is a failure. |
| `piiBlocked` | Calls blocked by the name guard (status `pii_blocked`). `pii_unchecked` refusals are not counted here. |

The `bedrock` block and the rows endpoint cover Bedrock calls only.

| Summary number | Drill-down metric and optional filters | ID returned |
| --- | --- | --- |
| Tracker processing and auto-post rate | `processed`, `autoPosted` | Tracker entry |
| Held rows | `held`, optionally `reason` | Tracker entry |
| Distinct rows corrected after auto-post | `correctedRows` | Tracker entry |
| Correction events by field | `corrections` with field name in `reason` | Correction |
| Judge outcomes and disagreement | `judge`, optionally `reason=agree/disagree/unsure/unavailable` and `mode=shadow/enforce/unknown` | Tracker entry |
| Bedrock traffic | `calls`, `errors`, `fallbacks` | AI call log |
| Latency, cost and token inputs | `latencyMs`, `costUsd`, `unknownPrices`, `inputTokens`, `outputTokens` | AI call log |

Filter any Bedrock metric with `model` and/or `feature`. A percentile uses all measured call latencies in the selected bucket. The drill-down lists the contributing calls. Errors include terminal transport failures and recorded malformed responses from a JSON-required call. A category escalation or a recorded judge backup invocation counts as a fallback. Retries against the same model are part of one logged call. Historical judge calls written without a fallback marker can undercount fallbacks. A missing price makes the bucket's `costUsd` **unknown**. `knownCostUsd` is the priced subtotal and `unknownPrices` counts affected calls. Boot smoke tests can appear in CloudWatch without a database audit row.

When comparing `ai_call_log` across this rollout, mark the deployment time. Earlier versions recorded `ok` when a JSON-required call returned malformed output. New rows record `malformed`, which counts toward Bedrock errors. Earlier versions also stored zero input tokens, output tokens, cost and latency as SQL `NULL`. New rows preserve zero in all four columns. Historical null costs remain unknown and null latencies are excluded from percentiles.

Tracker counts describe current, non-deleted entries grouped by their latest AI attempt. A held entry counts as processed by the pipeline even while it awaits posting. Older holds without an attempt timestamp use the suggestion timestamp or entry creation time. Auto-posts require a processed entry and an auto-applied suggestion. Reviewer-assisted posts are excluded when recorded or identifiable from older override evidence. Older records can lack that evidence. Reprocessing, manual resolution, deletion and later edits can change a historical cohort.

CloudWatch counts individual attempts. When a caller supplies a nested Knex transaction, releasing its savepoint can emit a posting, hold, judge or correction event before the outer transaction commits. An outer rollback can therefore leave an event without a corresponding database row. Reconcile a suspected discrepancy using the account summary and drill-down. The daily posting and correction rate alarms read committed database rows.

Rates in the API are fractions. A zero denominator gives `null`. Auto-post rate divides autonomous posts by processed entries. Correction rate counts each corrected auto-post once, divided by auto-posts from the **same posting cohort**, even when the reviewer edits it later. Judge disagreement divides disagreements by agree + disagree + unsure. Unavailability is tracked separately. Historical evidence without a recorded mode is `unknown` unless a judge-specific enforcement hold identifies it.

## Verify the first rollout

With Jon’s approval, run the summary against a representative staging PostgreSQL copy for a known account over 92 inclusive days. Repeat for one business. Compare the period latency percentiles with a direct `percentile_cont` over that account’s Bedrock call rows, and reconcile distinct corrected entries against a posting day with multiple field edits on one entry. Compare summary counts to drill-down IDs for buckets below the 200-row cap. Capture elapsed time and the read-only summary query’s `EXPLAIN (ANALYZE, BUFFERS)` plan. Check the entity lookups and grouping sorts for repeated scans or disk spills before relying on the dashboard.

## Alarm response

| Alarm | Investigation and response |
| --- | --- |
| Judge disagreement above 15% over one day | Compare disagreement counts, denominators, modes and businesses. Inspect disagreeing entry IDs and independently check the proposed client, job, work type and billability against the reviewer’s decision. Compare recent judge/proposer changes. Keep questionable work in review. |
| At least five Bedrock errors in ten minutes | Use the alarm time window and model series. Drill into that day’s call IDs and correlate audit timestamps, model IDs, features and terminal status. Check permissions, model availability, throttling and recent setting changes. Restore a known-good setting after approval. Avoid replaying already posted rows. |
| Auto-post rate more than 30% below the previous seven-day average | At 00:10 UTC the scheduler compares yesterday's rate with the arithmetic mean of active days in the preceding seven calendar days. A fall from 80% to 55% is a 31.25% relative drop. Compare holds by reason and business, reviewer-assisted postings, input mix, confidence thresholds and updated rules. Investigate the largest new hold group before changing a gate. |
| More than 10% of a daily posting cohort corrected | Find `ai.dailyCorrectionPct` EMF events for the alarm interval in CloudWatch Logs. Their `cohortDay` identifies the posting day. The daily job revisits older posting days that received a correction yesterday. Compare `correctedRows` with `autoPosted`, then drill by correction field. Review the affected work before billing. Multiple field edits on one entry count once in this rate. |

The alarms aggregate across accounts in the deployment region. Open the account summary for each affected account you administer to locate the contributing businesses. A missing datapoint can mean no activity or a disabled emitter. Check backend log forwarding, `METRICS_EMF=on`, scheduled automations and the last daily rollup before closing an incident.

## Configuration and recovery

1. Record the incident window, release revision, affected model IDs, feature, rule IDs, entry IDs and denominators. Compare the effective release configuration with the last known-good revision. Review changes to categorization and matching prompts, the judge schema, eligibility thresholds, entity attribution and billing rules. Use the billing reviewer’s independently confirmed decision as ground truth.
2. For an approved judge change, set `TIME_TRACKER_JUDGE` in the release environment and restart the backend workers. `shadow` records a decision while normal posting gates remain active. `enforce` requires agreement and holds disagreements, uncertainty and unavailability. `off` skips the judge. A shared proposer/judge provider forces shadow. If unsafe posts are possible, pause autonomous ingest with `TIME_TRACKER_AI_FEATURE_FLAG=off` and review pending work before relaxing enforcement.
3. For a model rollback, restore the previous model ID for each affected role using the [AI model configuration](ai-models.md). Restart through the approved release process and verify the model/feature in new audit rows. Check known pricing, error volume and a fresh reviewed sample.
4. This backend revision has no consumer for `UPLOAD_DESCRIPTION_CHECK`. For a release that ships the upload check, confirm its supported mode names and restart requirements in that release’s handler. Change the upload service’s setting through the same approved process or restore its previous value/release. Verify with a test upload and its feedback before resuming the rollout.
5. Correct confirmed mistakes through Work review and the normal billing correction workflow. Record the cause, affected IDs, correction owner and the first healthy monitoring interval. Compare the next completed cohort and repeat the independent sample after remediation.

## Weekly 20-row spot check

Each week, select the previous complete UTC week and record the date range. Sample 20 auto-posted entries across active businesses and days. Choose business/day buckets in proportion to auto-post volume and include low-volume businesses on a rotating basis. Randomize within each bucket. If a bucket hits the 200-ID cap, use the authorized ledger review surface to sample across its full population. If fewer than 20 rows exist, inspect all and record the denominator.

Have a billing reviewer independently determine client, job, work type and billability from authorized source records before revealing the AI decision. Compare each field and the final transaction, then inspect the judge verdict and any correction history. Record counts correct out of reviewed per field, wholly correct rows out of reviewed, judge misses, unavailable verdicts and sample coverage by business. Absence of a correction alone does not establish accuracy. Review holds separately when diagnosing false positives. Assign a cause and owner for every confirmed failure, correct affected entries, and repeat the same check after a model, prompt or rule change.

## Operating notes (checked 2026-11-28 on a local copy of production)

**Speed.** The summary for 30 and for 92 days each took about 1.2 s; a drill-down took about 1.1 s.

**What it showed** for the last 30 days:
- 1,353 tracker rows, 82% auto-posted, 145 held;
- 1,419 Bedrock calls, costing $5.25.

**Days are UTC days.** The timestamp columns hold UTC times, so work entered after 5 pm Arizona time counts on the next day.

**Business attribution.**
- Rows uploaded before the business cutover are attributed to the business the cutover assigned, usually the default. Older Kimmel Financial work therefore counts under the default business.
- New uploads are attributed by the business name on the tracker.

**Cohort gauges.** The daily auto-post and correction-rate gauges are published only by an instance running with both `RUN_SCHEDULED_AUTOMATIONS=true` and `METRICS_EMF=on`.
- Run exactly one such instance. More than one publishes duplicates.
- The auto-post-drop and correction-rate alarms treat missing data as not breaching. If no instance publishes, they stay silent, so check that the gauges appear on the dashboard after deploying.

**What `bedrock.error` counts.** It counts transport errors and malformed JSON from the classifier call. A judge reply that can't be read is recorded as a successful call, and shows up only as a judge verdict of "unavailable".

