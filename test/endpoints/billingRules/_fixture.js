const { buildStubDb } = require('../billingReview/_stubDb');

const line = { accountId: 9001, workDescriptionId: 2, customerJobId: 3 };
function fixture(rules = [], unlisted = true, rawQuery) {
   const account = { account_id: line.accountId };
   return buildStubDb({
      customers: [{ ...account, customer_id: 6, display_name: 'Client', is_billable: true }],
      billing_entities: [{ ...account, billing_entity_id: 1, name: 'Default', is_default: true, version: 1, billing_increment_minutes: 6, bill_unlisted_work: unlisted }],
      customer_general_work_descriptions: [{ ...account, general_work_description_id: 2, general_work_description: 'Consulting', is_general_work_description_active: true }],
      customer_jobs: [{ ...account, customer_job_id: 3, job_type_id: 4 }],
      customer_job_types: [{ ...account, job_type_id: 4, customer_job_category_id: 5, job_description: 'Annual', is_job_type_active: true }],
      customer_job_categories: [{ ...account, customer_job_category_id: 5, customer_job_category: 'Accounts', is_job_category_active: true }],
      billability_rules: rules.map(([subject_kind, subject_id, is_billable]) =>
         ({ ...account, billing_entity_id: 1, subject_kind, subject_id, is_billable }))
   }, rawQuery);
}

module.exports = { fixture, line };
