'use strict';
const { parseOptions: parseCommon, targetTransaction, runCli } = require('./admin-cli');
const audit = require('../../src/utils/auditContext');
const { sanitizeFields } = require('../../src/utils/sanitizeFields');
const { restoreDataTypesJobTypeTableOnCreate } = require('../../src/endpoints/jobType/jobTypeObjects');
const jobTypes = require('../../src/endpoints/jobType/jobType-service');
const billingRules = require('../../src/endpoints/billingRules/billingRules-service');

function parseOptions(args, env) {
   const options = parseCommon(args, env, {
      'job-type-name': { type: 'string', default: 'Advisory Services' },
      'category-name': { type: 'string', default: 'Securities' }
   });
   const jobTypeName = options['job-type-name'];
   const categoryName = options['category-name'];
   if (!jobTypeName.trim() || !categoryName.trim()) throw new Error('--job-type-name and --category-name must have nonblank names.');
   return { ...options, jobTypeName, categoryName };
}

function run(db, options) {
   const { accountId, actorId, jobTypeName, categoryName, apply, reason } = options;
   return targetTransaction(db, options, 'script/set-business-default-job-type', apply, async (trx, entity) => {
      const entityId = entity.billing_entity_id;
      const categories = await trx('customer_job_categories').where({ account_id: accountId, customer_job_category: categoryName })
         .select('customer_job_category_id', 'billing_entity_id').limit(2);
      if (categories.length !== 1) throw new Error('--category-name must match exactly one category in the selected account.');
      const category = categories[0];
      if (category.billing_entity_id != null && category.billing_entity_id !== entityId) throw new Error('Category belongs to another business.');
      const categoryId = category.customer_job_category_id;
      const active = await trx('customer_job_types').where({ account_id: accountId, customer_job_category_id: categoryId,
         job_description: jobTypeName, is_job_type_active: true }).select('job_type_id').orderBy('job_type_id');
      let type = active.find(t => t.job_type_id === entity.default_job_type_id) || active[0];
      const create = !type;
      const setDefault = create || type.job_type_id !== entity.default_job_type_id;
      if (create && sanitizeFields({ jobTypeName }).jobTypeName !== jobTypeName) {
         throw new Error('The job-type form would change the requested name. Choose an exact name it can store.');
      }
      if (apply && setDefault) {
         if (create) {
            await audit.setReason(trx, reason);
            type = await jobTypes.createJobType(trx, restoreDataTypesJobTypeTableOnCreate({
               accountID: accountId, userID: actorId, customerJobCategory: categoryId, jobDescription: jobTypeName,
               bookRate: 0, estimatedStraightTime: 0
            }));
         }
         await billingRules.updateEntity(trx, accountId, actorId, { entityId, defaultJobTypeId: type.job_type_id, reason });
      }
      return { account_id: accountId, billing_entity_id: entityId, category_id: categoryId, job_type_id: type?.job_type_id ?? null,
         job_type_name: jobTypeName, previous_default_job_type_id: entity.default_job_type_id, dry_run: !apply,
         counts: apply ? { job_types_created: Number(create), defaults_set: Number(setDefault) }
            : { job_types_to_create: Number(create), defaults_to_set: Number(setDefault) } };
   });
}

if (require.main === module) runCli(parseOptions, run).catch(err => { console.error(err.message); process.exitCode = 1; });
module.exports = { parseOptions, run };
