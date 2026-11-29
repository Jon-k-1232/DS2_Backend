'use strict';
const rules = require('../billingRules/line-rules');

// Queue key for an unprocessed row with no stored hold reason (never run through
// AI, or released by a business assignment). Derived when read; never stored.
const NOT_PROCESSED = 'not_processed';

// Corrupt or label-only historical JSON must stay reviewable without a cast error.
const jsonId = expr => `CASE WHEN (${expr}) ~ '^[1-9][0-9]{0,9}$'
   THEN CASE WHEN (${expr})::bigint<=2147483647 THEN (${expr})::integer END END`;
const suggestedId = field => jsonId(`d#>>'{suggested,${field}}'`);
const flags = ['customer', 'job', 'work_type'];
const ids = ['customer_id', 'customer_job_id', 'general_work_description_id'];
const billableOnly = flags.map(f => `d#>>'{fields,${f}}'='ok'`).join(' AND ');
const corrected = flags.map((f, i) => `(d#>>'{fields,${f}}'='ok' OR ${suggestedId(ids[i])} IS NOT NULL)`).join(' AND ');
// These alternatives are ordered. Both the aggregate query and the locked
// posting check use this allowlist, so a new hold always requires manual review.
const choices = [
   ['no_matching_job', 'can_create', 'create_job_and_post'],
   ['judge_disagreed', 'only_billability', 'post_not_billable'],
   ['not_billable', 'resolved', 'post_not_billable'],
   ['rule_not_billable', 'rule_blocks', 'post_not_billable'],
   ['billability_rule', 'rule_blocks', 'post_not_billable'],
   ['judge_disagreed', 'concrete_correction', 'post_as_suggested']
];
const selectAction = row => choices.find(([reason, condition]) =>
   row.ready && row.hold_reason === reason && row[condition])?.[2] || 'assign_client';
const actionCase = `CASE ${choices.map(([reason, condition, type]) =>
   `WHEN ready AND hold_reason='${reason}' AND ${condition} THEN '${type}'`).join(' ')} ELSE 'assign_client' END`;

function query(db, accountId, entityId, entryId) {
   const single = entryId != null;
   return db.raw(`
      WITH held AS (
         SELECT e.timesheet_entry_id AS entry_id, e.account_id,
            coalesce(e.hold_reason,'${NOT_PROCESSED}') AS hold_reason, e.duration,
            e.matched_user_id, e.suggested_customer_id, s.suggested_general_work_description_id AS work_id,
            coalesce(e.ai_payload->'hold',s.ai_payload->'hold') AS d,
            coalesce(e.ai_payload#>>'{suggestion,customer_job_id}',s.ai_payload#>>'{suggestion,customer_job_id}') AS suggested_job,
            coalesce(public.ds2_effective_entity(e.account_id,'timesheet_entries',e.timesheet_entry_id,e.billing_entity_id),
               CASE WHEN cardinality(m.ids)=1 THEN m.ids[1] END) AS entity_id,
            round(ceil(e.duration/6.0)/10 * coalesce(u.billing_rate,0),2) AS estimate
         FROM public.timesheet_entries e
         LEFT JOIN public.ai_time_tracker_transaction_suggestions s
            ON s.account_id=e.account_id AND s.timesheet_entry_id=e.timesheet_entry_id
         LEFT JOIN public.users u ON u.account_id=e.account_id AND u.user_id=e.matched_user_id
         CROSS JOIN LATERAL (SELECT public.ds2_entity_match(e.account_id,e.entity) AS ids) m
         WHERE e.account_id=? AND NOT e.is_processed AND NOT e.is_deleted
            ${single ? 'AND e.timesheet_entry_id=? FOR UPDATE OF e' : ''}
      ), lines AS (
         SELECT h.*, ${jsonId("d#>>'{suggestions,0,job_type_id}'")} AS top_type,
            coalesce(${suggestedId('customer_id')},suggested_customer_id) AS customer_id,
            coalesce(${suggestedId('general_work_description_id')},work_id) AS general_work_description_id,
            coalesce(${suggestedId('customer_job_id')},${jsonId("d->>'customer_job_id'")},
               ${jsonId("d#>>'{proposed,customer_job_id}'")},${jsonId('suggested_job')}) AS customer_job_id
         FROM held h ${entityId == null ? '' : 'WHERE h.entity_id=?'}
      ), facts AS (
         SELECT l.*, (l.entity_id IS NOT NULL AND l.matched_user_id IS NOT NULL AND l.customer_id IS NOT NULL
            AND w.general_work_description_id IS NOT NULL) AS ready,
            (j.customer_id=l.customer_id AND NOT ${rules.wrongBusiness}) AS resolved,
            cardinality(${rules.reasons})>0 AS blocked
         FROM lines l ${rules.joins}
      ), eligibility AS (
         SELECT f.*, top_type IS NOT NULL AS can_create, resolved AND blocked AS rule_blocks,
            resolved AND ${billableOnly} AND d#>>'{fields,billable}' IN ('wrong','unsure')
               AND (d#>'{suggested,billable}'='false'::jsonb OR blocked) AS only_billability,
            resolved AND ${corrected}
               AND (d#>>'{fields,billable}'='ok' OR jsonb_typeof(d#>'{suggested,billable}')='boolean')
               AND (${ids.map(f => suggestedId(f) + ' IS NOT NULL').join(' OR ')}) AS concrete_correction
         FROM facts f
      ), actions AS (SELECT f.*, ${actionCase} AS action FROM eligibility f),
      plans AS (
         SELECT a.*, CASE action
            WHEN 'create_job_and_post' THEN jsonb_build_object('jobTypeId',top_type)
            WHEN 'post_as_suggested' THEN jsonb_strip_nulls(jsonb_build_object(
               'customer_id',customer_id,'customer_job_id',customer_job_id,'general_work_description_id',general_work_description_id,
               'is_transaction_billable',CASE WHEN jsonb_typeof(d#>'{suggested,billable}')='boolean' THEN d#>'{suggested,billable}' END))
            ELSE '{}'::jsonb END AS payload
         FROM actions a
      )
      ${single ? `SELECT hold_reason,ready,can_create,only_billability,resolved,rule_blocks,concrete_correction,
               payload,customer_id,customer_job_id,general_work_description_id,matched_user_id FROM plans`
         : `SELECT hold_reason,action,payload,count(*)::integer AS count,sum(duration) AS minutes,sum(estimate) AS amount,
            min(left(d#>>'{suggestions,0,label}',100)) AS type_label,
            (array_agg(entry_id ORDER BY entry_id))[1:200] AS ids
            FROM plans GROUP BY hold_reason,action,payload ORDER BY hold_reason,action,payload`}
   `, [accountId, ...[entryId, entityId].filter(v => v != null)]);
}
const labels = {
   create_job_and_post: 'Create job and post', post_not_billable: 'Post as not billable',
   post_as_suggested: 'Post with suggested changes', assign_client: 'Review individually'
};
const reasons = {
   no_matching_job: 'No matching job', judge_disagreed: 'Second review flagged a difference',
   low_ai_confidence: 'Suggested match needs review', bedrock_error: 'Automatic review failed',
   employee_not_matched: 'Employee needs matching', transaction_deleted: 'Previously posted work was deleted',
   [NOT_PROCESSED]: 'Not processed yet'
};
async function list(db, accountId, entityId) {
   const { rows } = await query(db, accountId, entityId);
   return rows.map(({ hold_reason: holdReason, action, payload, count, minutes, amount, type_label: typeLabel, ids: entryIds }) => ({
      key: JSON.stringify([holdReason, action, payload]), holdReason,
      label: reasons[holdReason] || holdReason.replace(/_/g, ' ').replace(/^./, c => c.toUpperCase()),
      count, minutes: Number(minutes), amountEstimate: Number(amount), entryIds,
      suggestedAction: { type: action, payload, label: action === 'create_job_and_post' && typeLabel ? `Create ${typeLabel} and post` : labels[action] }
   }));
}
module.exports = { list, query, selectAction, NOT_PROCESSED };
