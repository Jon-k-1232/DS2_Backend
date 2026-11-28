'use strict';

const judge = require('../../ai_integrations/judge');
const { judgeHistory } = require('../../ai_integrations/customerHistoricalPatterns');
const { _knownNamesFromCatalogs, PII_COLUMNS } = require('../../utils/piiRedactor');
const { planPostingJob } = require('../job/tracker-jobs');
const { resolveRuleBillability } = require('../billingRules/billingRules-service');

async function preview(db, { jobArgs, workId, workLabel, customerMatch, workSource, billability,
   business, minutes, catalogs, models, bedrockInvoker }) {
   const { accountId, customerId, entry, userId, pick, overrideId } = jobArgs;
   const job = await planPostingJob(db, jobArgs);
   const entityId = entry.billing_entity_id;
   const [policy, history, customer] = await Promise.all([
      resolveRuleBillability(db, { accountId, entityId, workDescriptionId: workId, customerJobId: job.jobId }),
      judgeHistory(db, accountId, customerId, workId),
      db('customers').where({ account_id: accountId, customer_id: customerId }).first('is_billable')
   ]);
   const rules = policy.reasons.map(r => r.kind);
   // A planned job has no customer_jobs row for resolveRuleBillability to join yet.
   if (job.jobId == null) {
      const denied = await db('billability_rules').where({ account_id: accountId, billing_entity_id: entityId, is_billable: false })
         .where(q => q.where({ subject_kind: 'job_type', subject_id: job.typeId })
            .orWhere({ subject_kind: 'job_category', subject_id: job.categoryId ?? null })).select('subject_kind');
      rules.push(...denied.map(r => r.subject_kind));
   }
   const sources = {
      customer: customerMatch.reason === 'canonical_name_match' ? 'canonical' : customerMatch.tier,
      work_type: workSource,
      job: overrideId ? 'reviewer_override' : job.jobId == null || job.jobId !== pick?.jobId ? 'roll_forward' : pick.source,
      billable: rules.length ? 'billing_rule' : customer?.is_billable === false ? 'customer_policy' : billability.source
   };
   const basis = { customer_id: customerId, customer_job_id: job.jobId, job_type_id: job.typeId,
      general_work_description_id: workId, is_transaction_billable: Boolean(billability.billable && customer &&
         customer.is_billable !== false && !rules.length), auto_created: job.jobId == null, rules, sources };
   const knownNames = (catalogs.knownNames || _knownNamesFromCatalogs(catalogs.customers, catalogs.employees))
      .concat(PII_COLUMNS.map(k => entry[k]).filter(Boolean));
   const record = await judge.review({ models, bedrockInvoker, knownNames,
      context: { db, accountId, userId, timesheetEntryId: entry.timesheet_entry_id },
      input: { notes: entry.notes, category: entry.category, minutes, business, work_type: workLabel,
         job_type: job.label, auto_created: basis.auto_created, billable: basis.is_transaction_billable,
         rules, sources, ...history } });
   return { judge: record, judge_basis: basis };
}

function check(mode, evidence, changed = false) {
   const record = evidence.judge;
   if (changed && !record.error) record.error = 'basis_changed';
   if (mode !== 'enforce' || (!record.error && record.verdict === 'agree')) return;
   const { fields, reason, suggested } = record;
   const holdReason = record.error ? 'judge_unavailable' : 'judge_disagreed';
   throw Object.assign(new Error(holdReason), { holdReason, evidence,
      holdDetail: { fields, reason: changed ? 'Judged proposal changed before posting' : reason, suggested } });
}

module.exports = { preview, check };
