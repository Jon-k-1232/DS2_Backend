'use strict';

const MONTHLY_NOTE_RE = /\b(payroll\w*|payoll\w*|paycheck\w*|monthly|bookkeep\w*|qbo|quickbooks|reconcil\w*|month[-\s]?end|aspire)\b/i;
const MONTHLY_JOB_RE = /\b(monthly|miscellaneous services|bookkeep\w*|payroll\w*)\b/i;
const TAX_RETURN_JOB_RE = /\b(tax\s+returns?|(personal|corporate|individual|business|partnership|trust|estate|fiduciary|gift)\s+(tax\s+)?returns?|1040[a-z-]*|1041|1065|1120[a-z-]*|990[a-z-]*|706|709|pitr|citr)\b/i;

const yearPrefix = /^\d{4}\b/;
const familyKey = label => label.replace(yearPrefix, '').toLowerCase()
   .replace(/\b(?:tax|income|returns?)\b/g, '').replace(/\s+/g, ' ').trim();

const allowedOwner = (owner, entityId) => owner == null || Number(owner) === Number(entityId);
const allowedJob = (job, entityId) => allowedOwner(job.billing_entity_id, entityId)
   && allowedOwner(job.category_entity_id, entityId);

// An uncategorized legacy type has no category owner. A foreign category is ineligible.
function withCategory(query, accountId) {
   return query.leftJoin('public.customer_job_categories as c', 'c.customer_job_category_id', 't.customer_job_category_id')
      .where(q => q.whereNull('t.customer_job_category_id').orWhere('c.account_id', accountId));
}

// Qualify the base tables: the guard uses raw ownership, including shared NULL roots.
function parentJobs(db, accountId, customerId) {
   return withCategory(db('public.customer_jobs as j')
      .join('public.customer_job_types as t', function () {
         this.on('t.job_type_id', 'j.job_type_id').andOn('t.account_id', 'j.account_id');
      }), accountId)
      .where({ 'j.account_id': accountId, 'j.customer_id': customerId }).whereNull('j.parent_job_id')
      .select('j.customer_job_id', 'j.job_type_id', 'j.billing_entity_id', 'j.is_job_complete',
         't.job_description', 't.customer_job_category_id', 'c.billing_entity_id as category_entity_id');
}

function planRollForward(roots, types, entry, previous) {
   const allowed = roots.filter(j => allowedJob(j, entry.billing_entity_id));
   const annual = allowed.filter(j => yearPrefix.test(j.job_description));
   const families = new Set(annual.map(j => familyKey(j.job_description)));
   const [family] = families;
   // Same source text and year pattern as the job picker (_resolveCustomerJob).
   const years = [...new Set([entry.category, entry.notes].join(' ').match(/\b20\d{2}\b/g) || [])];
   const date = entry.date && new Date(entry.date);
   const taxFamily = families.size === 1 && annual.some(j => TAX_RETURN_JOB_RE.test(j.job_description));
   const year = years.length === 1 ? years[0] : !years.length && taxFamily && date && Number.isFinite(date.getTime())
      ? String(date.getUTCFullYear() - 1) : null;
   const monthly = MONTHLY_NOTE_RE.test([entry.category, entry.notes].join(' '));
   const words = s => new Set((s || '').toLowerCase().match(/[a-z0-9]+/g) || []);
   const notes = words(entry.notes);
   const ranked = types.filter(t => allowedOwner(t.category_entity_id, entry.billing_entity_id))
      .map(t => {
         const label = t.job_description || '';
         const sameFamily = yearPrefix.test(label) && families.has(familyKey(label));
         const overlap = [...words(label)].filter(w => notes.has(w)).length;
         return { job_type_id: t.job_type_id, label, sameFamily, overlap };
      })
      .sort((a, b) => Number(b.sameFamily) - Number(a.sameFamily) || b.overlap - a.overlap || a.job_type_id - b.job_type_id);
   const matches = ranked.filter(t => t.sameFamily && t.label.slice(0, 4) === year);
   const fallback = allowed.find(j => j.customer_job_id === previous?.fallback_job_id);
   const compatible = !fallback || (yearPrefix.test(fallback.job_description) && familyKey(fallback.job_description) === family);
   const sameType = matches.length === 1
      ? roots.filter(j => j.is_job_complete === false && j.job_type_id === matches[0].job_type_id) : [];
   const foreignOpen = sameType.length > 0 && !sameType.some(j => allowedJob(j, entry.billing_entity_id));
   // Manual job creation allows one job per type per client. A completed job of the
   // target type means a person closed that engagement: never create a second one
   // automatically; let the reviewer post to it or reopen it.
   const completed = matches.length === 1 && !sameType.some(j => allowedJob(j, entry.billing_entity_id))
      ? allowed.find(j => j.job_type_id === matches[0].job_type_id && j.is_job_complete !== false) : null;
   // Monthly or payroll work never creates a year-specific job (owner rule: it bills
   // a monthly job, never a tax return); it keeps its monthly hold.
   if (!monthly && !foreignOpen && !completed && families.size === 1 && matches.length === 1 && compatible &&
       (!previous?.requested_tax_year || previous.requested_tax_year === year)) {
      return { jobTypeId: matches[0].job_type_id };
   }
   return {
      reason: monthly ? 'monthly_work_needs_monthly_job' : foreignOpen ? 'open_job_in_other_business' : completed ? 'completed_job_exists' :
         families.size !== 1 ? 'no_unique_job_family' : !year ? 'no_unique_target_year' :
         matches.length > 1 ? 'multiple_matching_job_types' : 'no_matching_job_type',
      ...(completed ? { completed_job_id: completed.customer_job_id } : {}),
      ...(year ? { requested_tax_year: year } : {}),
      suggestions: ranked.slice(0, 3).map(({ job_type_id, label, sameFamily, overlap }) => ({
         job_type_id, label, why: sameFamily ? 'same_job_family' : overlap ? 'matches_notes' : 'allowed_job_type'
      }))
   };
}

module.exports = { MONTHLY_NOTE_RE, MONTHLY_JOB_RE, TAX_RETURN_JOB_RE, familyKey, allowedJob, allowedOwner, withCategory, parentJobs, planRollForward };
