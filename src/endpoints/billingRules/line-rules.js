'use strict';

// l supplies account_id, entity_id, general_work_description_id and customer_job_id.
// Rule defaults and job ownership use different semantics for an unassigned line.
const joins = `
   LEFT JOIN public.billing_entities b ON b.account_id=l.account_id
      AND (b.billing_entity_id=l.entity_id OR (l.entity_id IS NULL AND b.is_default))
   LEFT JOIN public.customer_jobs j ON j.account_id=l.account_id AND j.customer_job_id=l.customer_job_id
   LEFT JOIN public.customer_job_types t ON t.account_id=l.account_id AND t.job_type_id=j.job_type_id
   LEFT JOIN public.customer_job_categories c ON c.account_id=l.account_id
      AND c.customer_job_category_id=t.customer_job_category_id
   LEFT JOIN public.customer_general_work_descriptions w ON w.account_id=l.account_id
      AND w.general_work_description_id=l.general_work_description_id
   ` + [['wr', 'work_description', 'w.general_work_description_id'], ['tr', 'job_type', 't.job_type_id'],
      ['cr', 'job_category', 'c.customer_job_category_id']].map(([alias, kind, column]) => `
   LEFT JOIN public.billability_rules ${alias} ON ${alias}.account_id=l.account_id
      AND ${alias}.billing_entity_id=b.billing_entity_id AND ${alias}.subject_kind='${kind}'
      AND ${alias}.subject_id=${column}`).join('');

const wrongBusiness = `((j.billing_entity_id IS NOT NULL AND j.billing_entity_id IS DISTINCT FROM l.entity_id)
   OR (c.billing_entity_id IS NOT NULL AND c.billing_entity_id IS DISTINCT FROM l.entity_id))`;
const reasons = `array_remove(ARRAY[
   CASE WHEN j.is_billable=false THEN concat('Job: ',COALESCE(t.job_description,concat('#',j.customer_job_id)),' is not billable') END,
   CASE WHEN wr.is_billable=false THEN concat('Work description: ',w.general_work_description) END,
   CASE WHEN tr.is_billable=false THEN concat('Job type: ',t.job_description) END,
   CASE WHEN cr.is_billable=false THEN concat('Job category: ',c.customer_job_category) END,
   CASE WHEN b.bill_unlisted_work=false AND wr.rule_id IS NULL THEN 'Unlisted work' END
], NULL)`;
module.exports = { joins, reasons, wrongBusiness };
