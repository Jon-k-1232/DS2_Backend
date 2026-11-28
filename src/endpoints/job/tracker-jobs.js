'use strict';

const { randomUUID } = require('crypto');
const { storage } = require('../../utils/auditContext');
const { lockCustomerLedger, ruleError } = require('../payments/ledger-helpers');
const jobService = require('./job-service');
const { restoreDataTypesJobTableOnCreate } = require('./jobObjects');
const { withCategory, parentJobs, allowedJob, allowedOwner, planRollForward } = require('./tracker-job-patterns');

async function trackerEntity(db, accountId, entry) {
   const entityResult = await db.raw("SELECT public.ds2_effective_entity(?, 'timesheet_entries', ?, ?) AS assigned, public.ds2_entity_match(?, ?) AS matches", [accountId, entry.timesheet_entry_id, entry.billing_entity_id || null, accountId, entry.entity || '']);
   const mapping = entityResult.rows[0];
   const entityId = mapping.assigned || (mapping.matches.length === 1 ? mapping.matches[0] : null);
   return { entityId, matches: mapping.matches };
}

function activeTypes(db, accountId) {
   return withCategory(db('public.customer_job_types as t'), accountId)
      .where({ 't.account_id': accountId, 't.is_job_type_active': true })
      .select('t.job_type_id', 't.job_description', 't.customer_job_category_id', 'c.billing_entity_id as category_entity_id');
}

// Caller holds the entry lock. Serialize with manual job writers before reading roots.
async function planPostingJob(trx, { accountId, customerId, entry, pick, overrideId, jobTypeId }, locked = false) {
   const read = (query, ...tables) => (locked ? query.forShare(...tables) : query).first();
   const existingJob = root => ({ jobId: root.customer_job_id, typeId: root.job_type_id,
      label: root.job_description, categoryId: root.customer_job_category_id });
   const entityId = entry.billing_entity_id;
   const roots = () => parentJobs(trx, accountId, customerId);
   if (overrideId || pick?.jobId) {
      let rootId = pick?.jobId;
      if (overrideId) {
         const id = Number(overrideId);
         const version = Number.isInteger(id) && id > 0 && id <= 2147483647 && await trx('public.customer_jobs').where({
            account_id: accountId, customer_id: customerId, customer_job_id: id
         }).first('parent_job_id', 'customer_job_id');
         rootId = version && (version.parent_job_id || version.customer_job_id);
      }
      const root = rootId && await read(roots().where('j.customer_job_id', rootId), 'j', 't');
      if (root && allowedJob(root, entityId) && (overrideId || root.is_job_complete === false)) return existingJob(root);
      if (overrideId) throw Object.assign(ruleError('Job is unavailable for this client and business.', 409), {
         holdReason: 'missing_required_field', holdDetail: { reason: 'invalid_job_override' }
      });
   }

   const allRoots = await roots();
   const explicit = jobTypeId != null;
   if (!explicit) {
      const plan = planRollForward(allRoots, await activeTypes(trx, accountId), entry, pick?.holdDetail);
      // A business with no job at all for this client (open or completed) uses its
      // default job type, when one is set (migration 055). Otherwise: hold.
      if (!plan.jobTypeId && entityId != null && !allRoots.some(j => allowedJob(j, entityId))) {
         const business = await trx('public.billing_entities')
            .where({ account_id: accountId, billing_entity_id: entityId, active: true }).first('default_job_type_id');
         // An inactive default, or one now owned by another business, holds as before.
         const usable = business?.default_job_type_id && await activeTypes(trx, accountId)
            .where('t.job_type_id', business.default_job_type_id).first();
         if (usable && allowedOwner(usable.category_entity_id, entityId)) {
            Object.assign(plan, { jobTypeId: usable.job_type_id, source: 'business_default' });
         }
      }
      if (!plan.jobTypeId) {
         const preserve = pick?.holdReason && pick.holdReason !== 'no_matching_job'
            && pick.holdDetail?.reason !== 'customer_has_no_open_parent_job';
         throw Object.assign(new Error('Tracker job needs review.'), {
            holdReason: preserve ? pick.holdReason : 'no_matching_job',
            holdDetail: preserve ? pick.holdDetail : plan
         });
      }
      jobTypeId = plan.jobTypeId;
   }

   const type = await read(activeTypes(trx, accountId).where('t.job_type_id', jobTypeId), 't');
   if (!type) throw ruleError('Active job type not found.', 404);
   if (!allowedOwner(type.category_entity_id, entityId)) throw ruleError('Job type belongs to another business.', 403);
   const open = allRoots.filter(j => j.job_type_id === jobTypeId && j.is_job_complete === false);
   const existing = open.find(j => allowedJob(j, entityId));
   if (existing) return existingJob(existing);
   if (explicit && open.length) throw ruleError('An open job of this type belongs to another business.', 409);
   // One job per type per client, as manual creation enforces (jobService.findDuplicateJob).
   // Automatic roll-forward never gets here with a completed job of the type (it holds
   // with completed_job_exists); a reviewer's explicit choice posts to that job.
   const completedRoot = allRoots.find(j => j.job_type_id === jobTypeId && allowedJob(j, entityId));
   if (completedRoot) return existingJob(completedRoot);
   return { jobId: null, typeId: jobTypeId, label: type.job_description, categoryId: type.customer_job_category_id };
}

async function jobForPosting(trx, args, checkPlan) {
   const { accountId, customerId, userId, entry } = args;
   await lockCustomerLedger(trx, accountId, customerId);
   const plan = await planPostingJob(trx, args, true);
   if (checkPlan) checkPlan(plan);
   if (plan.jobId != null) return plan.jobId;
   const jobTypeId = plan.typeId;
   const entityId = entry.billing_entity_id;

   const entryId = entry.timesheet_entry_id;
   const fields = restoreDataTypesJobTableOnCreate({
      accountID: accountId, customerID: customerId, jobTypeID: jobTypeId, userID: userId,
      quoteAmount: 0, notes: `Created automatically from tracker row #${entryId}`
   });
   const ctx = storage.getStore();
   // auditContext applies app.audit_reason via transaction-local set_config before the INSERT.
   const job = await storage.run({
      ...ctx, correlationId: ctx?.correlationId || randomUUID(), billingScope: true,
      billingEntityId: entityId, reason: `auto-created for tracker row #${entryId}`
   }, () => jobService.createJob(trx, { ...fields, billing_entity_id: entityId }));
   return job.customer_job_id;
}

module.exports = { trackerEntity, planPostingJob, jobForPosting };
