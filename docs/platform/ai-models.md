# Backend AI models

To swap a model, edit one role ID in `ROLES` and deploy the Node backend. Every task using that role picks up the change, including fallback attempts. The catalog in the same file defines the provider, token prices, output-token minimum, temperature support and requests per minute for each ID. Add a catalog entry when introducing a new model. [Model configuration](../../src/ai_integrations/modelConfig.js)

| Role | Pinned model | Tasks | Emergency override |
| --- | --- | --- | --- |
| primary | Fable 5.2 | Both category tiers, audit narrative | `AI_MODEL_PRIMARY` |
| judge | GPT-6.2 Astra | Cross-provider tracker review | `AI_MODEL_JUDGE` |
| judgeFallback | GPT-6.2 Sol | Tracker review fallback | `AI_MODEL_JUDGE_FALLBACK` |
| light | Haiku 5.5 | Description check, startup smoke test, audit narrative fallback | `AI_MODEL_LIGHT` |
| lightFallback | Sonnet 5.5 | Description check fallback | `AI_MODEL_LIGHT_FALLBACK` |
| onPrem | Nemotron 3 Super (office) | Customer-name tiebreak | None |

For an emergency swap, set the role’s environment variable to the Bedrock model ID and restart the backend workers. Startup logs show the effective override. Remove the variable and restart to restore the code pin. The Node backend ignores the former `BEDROCK_MODEL_TIMETRACKER*`, `BEDROCK_MODEL_AUDIT`, `BEDROCK_MODEL_DESCRIPTION_CHECK*` and `BEDROCK_RPM_*` variables. Rate limits apply per model ID per worker.

Fable requires Bedrock data-retention mode `aws_review` in the backend’s Bedrock region (default `us-west-2`). When both category tiers resolve to the same ID, a low-confidence, invalid, malformed or truncated answer ends the attempt. A transient call failure can still trigger a retry.

Choose judge models from a different provider than the primary model. A shared or unknown provider limits the judge to shadow mode. Retired models are refused (see [Newest models only](#newest-models-only)). Unknown IDs use a minimum output budget of 1,500 tokens, omit temperature and record a null token price.

The payment-image Lambda runs in a separate Python repository and has its own model settings.

## Newest models only

Owner rule: DS2 uses only the newest model versions. `assertCurrentModel` in `modelConfig.js` refuses these IDs, with or without a region prefix:

| Refused | Examples |
| --- | --- |
| Claude before generation 5 | Haiku 4.5, Sonnet 4.5, any Claude 3.x |
| OpenAI GPT before generation 6 | `openai.gpt-4o`, `openai.gpt-5` |
| GPT-OSS | `openai.gpt-oss-120b` |

The error reads `Model <id> is retired: DS2 uses only the newest model versions`. Task settings, every catalog lookup and the Bedrock client apply the guard, so a refused call sends nothing and writes no `ai_call_log` row.

An `AI_MODEL_<ROLE>` variable naming a retired model is ignored with a warning, and the role uses its pinned model. The exception is a GPT-OSS judge override, which removes that judge from the review chain.

To swap to a newer version, change that role’s one line in `ROLES` and deploy. A new ID also needs its catalog entry in `MODELS`; the unit test fails without it. Remove the superseded entry and update the list of current IDs in the [unit test](../../test/ai_integrations/modelConfig.spec.js). The guard compares generations only, so an older release within a current generation is not refused automatically. When a generation is retired, extend the guard’s patterns.

Old `ai_call_log` rows keep the `cost_usd` stored at call time. Nothing recalculates it, so retired models have no catalog price.

## Judge

The tracker judge uses GPT-6.2 Astra on Bedrock as its primary and GPT-6.2 Sol as its fallback. The `judge` and `judgeFallback` roles in `modelConfig.js` set these models. Production starts in shadow mode, which records a verdict for every AI tracker proposal and holds nothing.

In the 2026-11-30 offline evaluation on 292 real lines, Astra caught 77% of wrong Fable 5.2 proposals and flagged 51% of correct proposals. Astra agreed and Fable’s confidence was at least 0.85 on 15% of lines. Those lines were 95% accurate.

Once production shadow data supports enforcement, switch the Terraform variable `time_tracker_judge` to `enforce` to hold disagreements for human review.

## On-prem LLM

Client and staff names must never be sent to a cloud LLM. The customer-name tiebreak sends the tracker's customer name and up to five candidate client names, so it runs on the office LLM. The `onPrem` role has no environment override and the task has no fallback. [Local client](../../src/ai_integrations/local/localLlm.js)

The request path is:

1. DS2 backend in the AWS VPC
2. Site-to-site VPN to the office
3. Caddy on the office mini at `llm.hermes.bearabyte.com`, which checks the bearer token
4. Nemotron 3 Super on the Studio

The client posts to `${LOCAL_LLM_URL}/v1/chat/completions` with `Authorization: Bearer ${LOCAL_LLM_TOKEN}`, a 30-second timeout and no redirects. `X-Timeout-Ms` carries that request's timeout so the gateway can split it between Nemotron and its Gemma fallback. An `X-Upstream` response header of `nemotron` or `gemma` is returned as `upstream` and logged with the request ID; `ai_call_log.model_id` stays the requested model. In production the token comes from the Secrets Manager secret `ds2-prod-local-llm-token`. The secret must exist before Terraform can plan the backend stack.

**Failures go to human review, and names never go to Bedrock.** A missing URL or token, an error, a timeout, a busy gateway (HTTP 429 or 503), a truncated or unreadable answer, no match or an unknown ID holds the row as `ambiguous_customer_match` with its fuzzy candidates. The match reason is `local_llm_unavailable`, `llm_no_match` or `llm_returned_unknown_id`.

Each attempt with a database handle writes an `ai_call_log` row with provider `local`: model, feature, token counts, zero cost, latency and status. Prompt and response text is never stored, and local calls have no S3 LLM log. The upstream name has no column, so it appears only in the backend log. The AI monitoring summary counts local calls and their successes and failures; its usage, cost and drill-down figures cover Bedrock rows only.

## Token prices

The catalog holds USD per million tokens for input, output, cache read and 5-minute cache write: us-west-2 standard (`us.` profile) prices from the AWS Price List, checked 2026-11-30. [Cost](../../src/ai_integrations/bedrock/cost.js) adds all four. GPT-6.2 reports most of a prompt as a cache write, with only a few input tokens. `ai_call_log` has no cache columns, so its `input_tokens` excludes cached tokens while `cost_usd` includes them.

## PII guard on Bedrock calls

Every Bedrock call must pass `knownNames` (an array) or `piiFree: true` (fixed prompts only, such as the smoke test). [Guard](../../src/utils/piiGuard.js), [Bedrock client](../../src/ai_integrations/bedrock/index.js)

| Status | Meaning |
| --- | --- |
| `pii_unchecked` | Neither option was passed. Nothing was sent. |
| `pii_blocked` | The system prompt or a message contains a known name. Nothing was sent. |

A refused call writes an `ai_call_log` row (when there is a database handle and account) with the status and, for a block, `pii_blocked: N names`. No prompt text, names or S3 log are kept. `invokeBedrockModel` returns the status and `invokeBedrockClaude` throws an error carrying it. Callers do not try a fallback model. Categorization holds the row, the tracker judge reports itself unavailable, the upload description check shows its unavailable warning and the audit runs without a narrative.

Matching rules:

- Whole words only, ignoring case, accents, punctuation and spacing. A client called “Al” does not match “Annual”.
- Multi-word names match as phrases. “Last, First” also matches “First Last”, and a business name also matches without its legal form (LLC, Inc, Corp and similar).
- A single-word name counts only when it has at least four characters and is not on the stoplist.

Stoplist: bill, billing, will, mark, grant, rich, may, june, april, august, page, case, cash, chase, bank, trust, ford, park, hall, young, king, price, cost, rose, joy, hope, faith, grace, frank, gay, wade, cole, lane, dean, bond, gold, best, love, wise.

The guard is a backstop to redaction and only finds the names it is given:

| Call | Names checked |
| --- | --- |
| Categorization and tracker judge | Active customers (display, business and customer names), active staff display names, and the tracker row’s customer and employee fields |
| Upload description check | Customer, company, business and employee fields of the uploaded rows |
| Audit narrative | The audited customer, including an individual’s first and last names, and all staff display names |

A first or last name used alone is found only when it is supplied as its own entry. For example, a staff member listed as a full name is not found by first name alone in categorization or judge prompts.

A name that also appears in fixed prompt text or account reference data (work descriptions, job types, job descriptions) blocks every call containing it. Rename the record or remove the name from the reference text.
