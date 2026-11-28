# Model evaluation for DS2's AI tasks (2026-11-28)

**Question (Jon).** Test the Claude models, pick a model for each AI task in DS2, and show where AI can give the billing person time back. Not gpt-oss. Trello #50.

## How it was tested
- **Data:** 100 time lines that **people keyed by hand in 2025**, so a person chose the work type, not the AI ingest. Up to 8 lines per work type, 19 work types. Taken from a local, read-only copy of production. The firm's own clients are excluded.
- **Redaction:** notes went through the production redactor (known client and staff names plus Amazon Comprehend) before any call. A row was skipped if a name slipped through.
- **Prompt:** the production categorization prompt. **Notes only:** no tracker category and no client history, which production also uses, so this is a deliberately hard test.
- **Calls:** Bedrock only (Converse API). Nothing written to the app database or S3.
- **Scoring:** the same work-type label counts as correct, because some work types are duplicated (there are two "Quickbooks").

## Results

| Model | Right overall | Marked confident (≥ 0.75) | Right when confident | Avg time |
|---|---|---|---|---|
| Claude Haiku 4.5 (today's first pass) | 48% | 87% | 53% | 1.8 s |
| Claude Sonnet 4.5 (today's escalation) | 54% | 99% | 55% | 2.6 s |
| **Claude Haiku 5.5** | 48% | 30% | **87%** | 2.7 s |
| Claude Sonnet 5.5 | 50% | 28% | 79% | 2.0 s |
| Claude Opus 5.5 | 54% | 57% | 70% | 3.2 s |
| OpenAI GPT-6.2 Astra | 46% | 93% | 50% | 2.1 s |

## What it means
1. **Today's models are confidently wrong about half the time.** Haiku 4.5 and Sonnet 4.5 call 87–99% of lines confident but are right only 53–55% of the time. That is why so much reaches the billing person needing correction.
2. **The 5.5 models know when they're unsure.** Haiku 5.5 is confident on 30% of lines and right 87% of the time when it is. So DS2 can auto-post only those lines, with the judge agreeing, and hold the rest, instead of auto-posting guesses.
3. **About 50% overall is a ceiling set by the work-type list, not the models.**
   - People used "Create tax forms", "Tax Return Preparation" and "Administrative" interchangeably for the same kind of note.
   - Some work types are duplicated.
   - Merging overlapping work types and writing one-line definitions would likely raise accuracy more than any model change.
4. **GPT-6.2 Astra is overconfident as a categorizer** (93% confident, 50% right). It stays the **judge**, a different family from the proposer, but its judging must be measured in shadow mode before it is allowed to block anything.

## Blockers before upgrading production
- **No temperature setting.** Claude 5.5 and GPT-6.2 reject the `temperature` setting, and the app's Bedrock wrapper (`src/ai_integrations/bedrock/index.js`) always sends `temperature: 0`. Changing the model setting alone would break categorization.
- **Reasoning first.** Claude 5.5 thinks before answering. The code must read the text block, not the first block, and allow about 1,500 output tokens instead of 400; at 400, Haiku 5.5 cut off 46% of its answers.
- **Prices.** `bedrock/cost.js` has no prices for the 5.5 and GPT-6.2 models, so cost tracking would show $0. They are billed through AWS Marketplace and are not in the Bedrock price-list API.

## Selection

| Task | Model | Backup | Notes |
|---|---|---|---|
| Tracker categorization, first pass | **Claude Haiku 5.5** | Claude Opus 5.5 for low-confidence lines | Auto-post only when confident and the judge agrees. |
| Judge for every auto-decision | **OpenAI GPT-6.2 Astra** | OpenAI GPT-6.2 Sol | Never gpt-oss. Shadow mode first. |
| Upload description check (#48) | **Claude Haiku 5.5** | Claude Sonnet 5.5 | One call per tracker. |
| Client-name tie-break | **Claude Haiku 5.5** | Claude Sonnet 5.5 | Not yet measured separately. |
| Check-image reading (Lambda) | **Claude Sonnet 5.5** | Claude Opus 5.5 | Today Sonnet 4.5. Test on redacted sample images before switching. |
| Account audit summary | **Claude Haiku 5.5** | Claude Sonnet 5.5 | The prompt no longer contains names (card #47). |

## Where AI gives the billing person time back
In order of expected payoff, using 2026 production numbers where we have them:

1. **Stop bad lines at upload** (#48, #49). Vague descriptions and personal or PTO lines go back to the employee with line-by-line feedback, instead of being fixed later by the billing person. In 2026 there were 86 non-work lines billed and many vague notes.
2. **Billable boxes and per-business rules** (#38). KFA work and non-billable work types come in unbilled automatically. In 2026 that is 2,384 KFA lines and the over-billed phone, training and staff-meeting lines the billing person had to find.
3. **No guessing jobs; create them when clear** (#39). Fewer lines on the wrong job, fewer moves later. In 2026: 101 wrong-year lines and 16 non-tax lines on tax jobs.
4. **Auto-post only when confident and the judge agrees** (#42). Everything else waits in Work review, grouped by reason with bulk actions ("post these 40 as not billable", "create 2025 Personal Tax Return for these 6 and post").
5. **Pre-bill check and account explainer** (#43). Problems are flagged before a statement goes out, each with its fix.
6. **Monitoring** (#51). Accuracy is visible every day, and a drop is caught by an alarm, not by a client.
7. **Clean up the work-type list** (no AI). Merge duplicates and overlaps, and add short definitions. This is the biggest accuracy lever the test found.

## Next steps (in the plan)
- Fix the wrapper: no temperature for new models, read the text block, larger token budget, prices in `cost.js`.
- Re-run this test with the tracker category and client history included.
- Run the judge in shadow mode on the same lines.
- Then switch production settings one task at a time, watching the monitoring page.
