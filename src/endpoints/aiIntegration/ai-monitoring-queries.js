'use strict';

// The same facts drive the dashboard, cohort alarms and row-level evidence.
const effectiveEntity = `coalesce(public.ds2_effective_entity(e.account_id, 'timesheet_entries',
   e.timesheet_entry_id, e.billing_entity_id), CASE WHEN cardinality(m.ids) = 1 THEN m.ids[1] END)`;
const entityMatch = 'LEFT JOIN LATERAL (SELECT public.ds2_entity_match(e.account_id, e.entity) AS ids) m ON true';
// The unfiltered summary still returns business buckets. Resolve the same
// precedence as migration 037, with migration 028's unique active-name fallback.
const entityNames = `entity_names AS (
   SELECT label, min(b.billing_entity_id) AS entity_id
   FROM public.billing_entities b
   LEFT JOIN public.billing_entity_aliases a USING (account_id, billing_entity_id)
   CROSS JOIN LATERAL (VALUES (public.ds2_normalize_entity(b.name)),
      (public.ds2_normalize_entity(b.legal_name)), (a.normalized_alias)) names(label)
   WHERE b.account_id = :accountId AND b.active AND label <> ''
   GROUP BY label HAVING min(b.billing_entity_id) = max(b.billing_entity_id)
)`;
function entityLookup(entityId, breakdown) {
   if (entityId != null) return { value: effectiveEntity, joins: entityMatch };
   if (!breakdown) return { value: 'NULL::integer', joins: '' };
   return {
      value: 'coalesce(e.billing_entity_id, ls.billing_entity_id, la.billing_entity_id, br.billing_entity_id, n.entity_id)',
      joins: `LEFT JOIN public.legacy_billing_scopes ls ON ls.account_id = e.account_id
         AND ls.table_name = 'timesheet_entries' AND ls.record_id = e.timesheet_entry_id
      LEFT JOIN public.legacy_financial_entity_attributions la ON la.account_id = e.account_id
         AND la.table_name = 'timesheet_entries' AND la.record_id = e.timesheet_entry_id
      LEFT JOIN public.billing_entity_reviews rv ON rv.account_id = e.account_id
         AND rv.table_name = 'timesheet_entries' AND rv.record_id = e.timesheet_entry_id
      LEFT JOIN public.billing_entity_resolutions br ON br.account_id = rv.account_id AND br.review_id = rv.review_id
      LEFT JOIN entity_names n ON n.label = public.ds2_normalize_entity(e.entity)`
   };
}
const autoPosted = `e.is_processed AND s.status = 'auto_applied' AND
   coalesce(s.ai_payload->>'reviewer_assisted',
      CASE WHEN s.ai_payload#>>'{customer,tier}' = 'reviewer_override' OR s.ai_reason = 'reviewer override'
         THEN 'true' ELSE 'false' END) = 'false'`;

// Legacy transactions predate source_timesheet_entry_id. The migration's
// legacy estimate resolves only unambiguous training-example links.
const correctionLinks = `
   LEFT JOIN public.customer_transactions tx ON tx.account_id = c.account_id AND tx.transaction_id = c.transaction_id
   LEFT JOIN public.legacy_work_cost_estimates old ON old.account_id = c.account_id
      AND old.table_name = 'customer_transactions' AND old.record_id = c.transaction_id`;
const correctedEntry = 'coalesce(c.timesheet_entry_id, tx.source_timesheet_entry_id, old.source_timesheet_entry_id)';
const entityHold = "e.hold_reason IN ('entity_unknown','entity_ambiguous')";
const attemptTime = `coalesce(CASE WHEN NOT e.is_processed AND ${entityHold}
   AND e.ai_payload->>'entity_hold_epoch' ~ '^[0-9]{1,11}$'
   THEN to_timestamp((e.ai_payload->>'entity_hold_epoch')::bigint) AT TIME ZONE 'UTC' END,
   e.ai_attempted_at, s.updated_at, e.created_at)`;

// A correction to an old posting still needs to evaluate that day's full cohort.
const changedCohorts = `changed_cohorts AS (
   SELECT DISTINCT (${attemptTime})::date AS day
   FROM public.ai_reviewer_corrections c ${correctionLinks}
   JOIN public.timesheet_entries e ON e.account_id = c.account_id AND e.timesheet_entry_id = ${correctedEntry}
   JOIN public.ai_time_tracker_transaction_suggestions s ON s.account_id = e.account_id AND s.timesheet_entry_id = e.timesheet_entry_id
   WHERE c.created_at >= CAST(:to AS date) AND c.created_at < CAST(:to AS date) + 1
      AND NOT e.is_deleted AND ${autoPosted} AND c.created_at >= ${attemptTime}
)`;

function trackerFacts({ fleet = false, entityId }, breakdown = false) {
   const entity = entityLookup(entityId, breakdown);
   return `tracker_base AS (
      SELECT e.account_id, e.timesheet_entry_id AS id, ${attemptTime} AS attempted,
         ${entity.value} AS entity_id,
         (${autoPosted}) IS TRUE AS posted,
         CASE WHEN NOT e.is_processed AND e.hold_reason IS NOT NULL THEN
            CASE WHEN e.hold_reason ~ '^[a-z][a-z0-9_]{0,63}$' THEN e.hold_reason ELSE 'unknown' END END AS hold,
         CASE WHEN NOT e.is_processed AND ${entityHold} THEN NULL
            WHEN s.status = 'auto_applied' AND s.ai_payload->>'reviewer_assisted' IS NOT NULL
            THEN s.ai_payload->'judge' ELSE coalesce(e.ai_payload->'judge', s.ai_payload->'judge') END AS judge
      FROM public.timesheet_entries e
      LEFT JOIN public.ai_time_tracker_transaction_suggestions s ON s.account_id = e.account_id
         AND s.timesheet_entry_id = e.timesheet_entry_id
      ${entity.joins}
      WHERE ${fleet ? '' : 'e.account_id = :accountId AND'} NOT e.is_deleted
         AND (e.ai_attempted_at IS NOT NULL OR e.hold_reason IS NOT NULL OR s.status = 'auto_applied')
         ${fleet ? '' : `AND (e.ai_attempted_at >= CAST(:from AS date) OR e.created_at >= CAST(:from AS date)
            OR (NOT e.is_processed AND ${entityHold})
            OR (e.ai_attempted_at IS NULL AND e.timesheet_entry_id IN (
               SELECT timesheet_entry_id FROM public.ai_time_tracker_transaction_suggestions
               WHERE account_id = :accountId AND updated_at >= CAST(:from AS date))))`}
         AND (${attemptTime} >= CAST(:from AS date)
            ${fleet ? `OR (${attemptTime})::date IN (SELECT day FROM changed_cohorts)` : ''})
         AND ${attemptTime} < CAST(:to AS date) + 1
   ), tracker AS (
      SELECT *, attempted::date AS day,
         CASE WHEN judge->>'error' IS NOT NULL THEN 'unavailable'
            WHEN judge->>'verdict' IN ('agree','disagree','unsure') THEN judge->>'verdict' END AS verdict,
         CASE WHEN judge->>'mode' IN ('shadow','enforce') THEN judge->>'mode'
            WHEN hold IN ('judge_disagreed','judge_unavailable') THEN 'enforce' ELSE 'unknown' END AS mode
      FROM tracker_base ${entityFilter(entityId)}
   ), corrections AS (
      SELECT t.account_id, t.day, t.entity_id, t.id, c.correction_id,
         CASE WHEN c.field_name ~ '^[a-z][a-z0-9_]{0,63}$' THEN c.field_name ELSE 'unknown' END AS field_name, c.created_at
      FROM public.ai_reviewer_corrections c ${correctionLinks}
      JOIN tracker t ON t.account_id = c.account_id AND t.id = ${correctedEntry}
      WHERE t.posted AND c.created_at >= t.attempted
         ${fleet ? 'AND c.created_at < CAST(:to AS date) + 1' : ''}
   )`;
}

function entityFilter(entityId) {
   if (entityId === 'unassigned') return 'WHERE entity_id IS NULL';
   return entityId == null ? '' : 'WHERE entity_id = :entityId';
}

const trackerEvents = `events AS (
   SELECT day, entity_id, id, 'processed'::text AS metric, 'processed'::text AS reason, NULL::text AS mode FROM tracker
   UNION ALL SELECT day, entity_id, id, 'autoPosted', 'auto_posted', NULL FROM tracker WHERE posted
   UNION ALL SELECT day, entity_id, id, 'held', hold, NULL FROM tracker WHERE hold IS NOT NULL
   UNION ALL SELECT day, entity_id, id, 'judge', verdict, mode FROM tracker WHERE verdict IS NOT NULL
   UNION ALL SELECT DISTINCT day, entity_id, id, 'correctedRows', 'corrected', NULL FROM corrections
   UNION ALL SELECT day, entity_id, correction_id, 'corrections', field_name, NULL FROM corrections
)`;

// all_calls covers both providers; calls (usage, cost and drill-down) is Bedrock only.
function callFacts({ entityId }, breakdown = false) {
   const entity = entityLookup(entityId, breakdown);
   return `call_base AS (
      SELECT l.ai_call_log_id AS id, l.created_at::date AS day,
         ${entityId == null ? entity.value : `CASE WHEN e.timesheet_entry_id IS NOT NULL THEN ${entity.value} END`} AS entity_id,
         l.provider, l.status,
         l.model_id, CASE WHEN l.feature = 'tracker_judge_fallback' THEN 'tracker_judge' ELSE l.feature END AS feature,
         l.status IN ('error','malformed','truncated') AS error,
         (l.feature IN ('category_sonnet','tracker_judge_fallback') OR l.status = 'fallback') AS fallback,
         l.cost_usd, l.latency_ms, l.input_tokens, l.output_tokens
      FROM public.ai_call_log l
      ${entityId != null || breakdown ? 'LEFT JOIN public.timesheet_entries e ON e.account_id = l.account_id AND e.timesheet_entry_id = l.timesheet_entry_id' : ''}
      ${entity.joins}
      WHERE l.account_id = :accountId AND l.provider IN ('bedrock','local')
         AND l.created_at >= CAST(:from AS date) AND l.created_at < CAST(:to AS date) + 1
   ), all_calls AS (SELECT * FROM call_base ${entityFilter(entityId)}),
   calls AS (SELECT * FROM all_calls WHERE provider = 'bedrock')`;
}

// GROUPING distinguishes an actual unassigned business from an all-businesses rollup.
const bucket = 'day::text AS day, entity_id, grouping(entity_id) AS all_entities';
const periods = 'GROUPING SETS ((day, entity_id), (day), (entity_id), ())';

function summaryQuery(params) {
   return `WITH ${params.entityId == null ? entityNames + ',' : ''}
      ${trackerFacts({ entityId: params.entityId }, true)}, ${trackerEvents}, ${callFacts(params, true)},
      counts AS (
         SELECT ${bucket}, metric, reason, mode, count(*) AS n
         FROM events GROUP BY ${periods}, metric, reason, mode
      ), usage AS (
         SELECT ${bucket}, grouping(model_id) AS all_models, model_id, feature,
            count(*) AS calls, count(*) FILTER (WHERE error) AS errors,
            count(*) FILTER (WHERE fallback) AS fallbacks,
            count(*) FILTER (WHERE cost_usd IS NULL) AS unknown_prices, sum(cost_usd) AS known_cost,
            sum(input_tokens) AS input_tokens, sum(output_tokens) AS output_tokens,
            percentile_cont(0.5) WITHIN GROUP (ORDER BY latency_ms) AS p50,
            percentile_cont(0.95) WITHIN GROUP (ORDER BY latency_ms) AS p95
         FROM calls GROUP BY ${periods}, GROUPING SETS ((model_id, feature), ())
      ), providers AS (
         SELECT 'providers'::text AS kind, ${bucket},
            count(*) FILTER (WHERE provider = 'bedrock') AS bedrock_calls,
            count(*) FILTER (WHERE provider = 'local') AS local_calls,
            count(*) FILTER (WHERE provider = 'local' AND status = 'ok') AS local_succeeded,
            count(*) FILTER (WHERE status = 'pii_blocked') AS pii_blocked
         FROM all_calls GROUP BY ${periods}
      )
      SELECT to_jsonb(counts) AS fact FROM counts
      UNION ALL SELECT to_jsonb(usage) AS fact FROM usage
      UNION ALL SELECT to_jsonb(providers) AS fact FROM providers`;
}

const callMetrics = new Map(Object.entries({
   calls: 'true', errors: 'error', fallbacks: 'fallback', unknownPrices: 'cost_usd IS NULL',
   costUsd: 'cost_usd IS NOT NULL', latencyMs: 'latency_ms IS NOT NULL',
   inputTokens: 'input_tokens IS NOT NULL', outputTokens: 'output_tokens IS NOT NULL'
}));
const trackerMetrics = ['processed', 'autoPosted', 'held', 'judge', 'correctedRows', 'corrections'];
const metrics = [...trackerMetrics, ...callMetrics.keys()];

function rowsQuery(params) {
   if (callMetrics.has(params.metric)) {
      return `WITH ${callFacts(params)}
         SELECT id, CASE WHEN error THEN 'error' WHEN fallback THEN 'fallback' ELSE 'ok' END AS reason
         FROM calls WHERE ${callMetrics.get(params.metric)}
            ${params.model ? 'AND model_id = :model' : ''} ${params.feature ? 'AND feature = :feature' : ''}
         ORDER BY id LIMIT :limit`;
   }
   return `WITH ${trackerFacts({ entityId: params.entityId })}, ${trackerEvents}
      SELECT id, reason FROM events WHERE metric = :metric
         ${params.reason ? 'AND reason = :reason' : ''} ${params.mode ? 'AND mode = :mode' : ''}
      ORDER BY id LIMIT :limit`;
}

// In the correction writer this checks the very transaction that was edited,
// including its legacy tracker link. It reads no labels or correction contents.
const editedAutoPost = `SELECT 1 FROM public.customer_transactions tx
   LEFT JOIN public.legacy_work_cost_estimates old ON old.account_id = tx.account_id
      AND old.table_name = 'customer_transactions' AND old.record_id = tx.transaction_id
   JOIN public.timesheet_entries e ON e.account_id = tx.account_id
      AND e.timesheet_entry_id = coalesce(tx.source_timesheet_entry_id, old.source_timesheet_entry_id)
   JOIN public.ai_time_tracker_transaction_suggestions s ON s.account_id = e.account_id AND s.timesheet_entry_id = e.timesheet_entry_id
   WHERE tx.account_id = :accountId AND tx.transaction_id = :transactionId AND NOT e.is_deleted AND ${autoPosted}`;

module.exports = { summaryQuery, rowsQuery, trackerFacts, changedCohorts, metrics, editedAutoPost };
