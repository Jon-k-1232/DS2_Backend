const { ruleError } = require('../payments/ledger-helpers');

function billabilityFields(job) {
   if (!Object.hasOwn(job, 'isBillable')) return {};
   if (typeof job.isBillable !== 'boolean') throw ruleError('isBillable must be a boolean.', 400, 'JOB_BILLABILITY');
   return { is_billable: job.isBillable };
}

const restoreDataTypesJobTableOnCreate = job => ({
   parent_job_id: Number(job.parentJobID) || null,
   account_id: Number(job.accountID),
   customer_id: Number(job.customerID),
   job_type_id: Number(job.jobTypeID),
   job_quote_amount: Number(job.quoteAmount),
   agreed_job_amount: Number(job.agreedJobAmount) || 0.0,
   current_job_total: Number(job.currentJobTotal) || 0.0,
   job_status: Number(job.jobStatus) || null,
   is_job_complete: Boolean(job.isJobComplete) || false,
   ...billabilityFields(job),
   is_quote: Boolean(job.isQuote) || false,
   created_by_user_id: Number(job.userID),
   // The New Job form sends `notes`; older callers may send `note`. Accept
   // either instead of silently dropping the value when only one is sent.
   notes: job.note ?? job.notes ?? null
});

const restoreDataTypesJobTableOnUpdate = job => ({
   customer_job_id: Number(job.customerJobID),
   parent_job_id: Number(job.parentJobID) || null,
   account_id: Number(job.accountID),
   customer_id: Number(job.customerID),
   job_type_id: Number(job.jobTypeID),
   job_quote_amount: Number(job.quoteAmount),
   agreed_job_amount: Number(job.agreedJobAmount) || 0,
   current_job_total: Number(job.currentJobTotal) || 0,
   job_status: Number(job.jobStatus) || null,
   is_job_complete: Boolean(job.isJobComplete) || false,
   ...billabilityFields(job),
   is_quote: Boolean(job.isQuote) || false,

   notes: job.note ?? job.notes ?? null
});

module.exports = {
   restoreDataTypesJobTableOnCreate,
   restoreDataTypesJobTableOnUpdate
};
