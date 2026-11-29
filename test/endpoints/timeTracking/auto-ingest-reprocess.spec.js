const knex = require('knex');
const { buildStubDb } = require('../billingReview/_stubDb');
const reviewWorkProvenance = require('../../../src/endpoints/timesheets/review-work-provenance');
const { _resolveEmployeeMatch, _resolveCustomerJob, processEntry } = require('../../../src/endpoints/timesheets/auto-ingest-orchestrator');
const { loadCustomerHistoricalPatterns } = require('../../../src/ai_integrations/customerHistoricalPatterns');
const { planPostingJob } = require('../../../src/endpoints/job/tracker-jobs');

describe('tracker reprocess', () => {
   const employees = [1, 2].map(user_id => ({ account_id: 1, user_id, display_name: 'Same Name' }));

   it('uses the saved reviewer correction on later runs even when the tracker owner differs', async () => {
      const entry = { account_id: 1, timesheet_entry_id: 5, user_id: 1, matched_user_id: 1, employee_name: 'Same Name' };
      const db = buildStubDb({ users: employees, timesheet_entries: [entry] });
      await db.transaction(trx => reviewWorkProvenance(trx, 1, 5, { employeeId: 2, costChangeReason: 'Correct the employee' }));
      const saved = await db('timesheet_entries').where({ timesheet_entry_id: 5 }).first();
      expect(saved).to.include({ user_id: 1, matched_user_id: 2 });
      expect(_resolveEmployeeMatch(saved, { employees }).userId).to.equal(2);
      expect(_resolveEmployeeMatch(saved, { employees }, { logged_for_user_id: 1 }).userId).to.equal(1);
   });

   async function captureHold(entry, catalogs, costSoFarUsd = 0) {
      const db = knex({ client: 'pg' });
      let hold;
      db.client.runner = query => ({ run: async () => {
         const { sql } = query.toSQL();
         if (sql.includes('ds2_effective_entity')) return { rows: [{ assigned: 4, matches: [4] }] };
         if (sql.includes('billing_entities')) return { active: true };
         if (sql.startsWith('update "timesheet_entries"')) {
            hold = query._single.update;
            return [5];
         }
         if (sql.startsWith('insert into "ai_time_tracker_transaction_suggestions"')) return [];
         throw new Error('Unexpected query: ' + sql);
      } });
      const handle = Object.assign(table => db(table), { raw: db.raw.bind(db), transaction: fn => fn(db) });
      const result = await processEntry({ db: handle, accountId: 1, userId: 1, entry, catalogs, costSoFarUsd });
      return { result, hold };
   }

   it('holds for an unavailable saved employee and preserves the correction for the next retry', async () => {
      const entry = { timesheet_entry_id: 5, user_id: 1, matched_user_id: 2, employee_name: 'Same Name' };
      const { result, hold } = await captureHold(entry, { employees: [employees[0]] });
      expect(result).to.include({ decision: 'hold', reason: 'employee_not_matched' });
      expect(hold).not.to.have.property('matched_user_id');
   });

   it('fills an empty employee match on hold while preserving a correction saved since the row was read', async () => {
      const entry = { timesheet_entry_id: 5, user_id: 1, matched_user_id: null };
      const { result, hold } = await captureHold(entry, { employees, account: { ai_daily_cost_cap_usd: 1 } }, 1);
      expect(result).to.include({ decision: 'hold', reason: 'ai_cost_cap_reached' });
      expect(hold.matched_user_id.toSQL()).to.include({ sql: 'coalesce(matched_user_id, ?)' });
      expect(hold.matched_user_id.toSQL().bindings).to.deep.equal([1]);
   });

   it('ranks eligible jobs before picking from history and holds when no business job fits', async () => {
      const jobs = [
         { customer_job_id: 10, billing_entity_id: 1, job_description: 'Accounting' },
         { customer_job_id: 20, billing_entity_id: 2, job_description: 'Planning' },
         { customer_job_id: 21, category_entity_id: 2, job_description: 'Consulting' }
      ];
      const counts = [100, 7].map((n, i) => ({ general_work_description_id: 6, customer_job_id: jobs[i].customer_job_id, n }));
      const db = knex({ client: 'pg' });
      let jobReads = 0;
      db.client.runner = query => ({ run: async () => {
         const { sql } = query.toSQL();
         if (sql.includes('from "public"."customer_jobs"')) {
            jobReads++;
            return jobs;
         }
         if (sql.includes('group by "general_work_description_id", "customer_job_id"')) return counts;
         return [];
      } });
      const cache = new Map();
      const patternsFor = entityId => loadCustomerHistoricalPatterns(db, 1, 55, { cache, entityId });
      const [first, second, neither] = await Promise.all([1, 2, 3].map(patternsFor));
      expect(jobReads).to.equal(1);
      expect(first.workDescToJobMap.get(6)).to.deep.equal({ customer_job_id: 10, count: 100 });
      expect(second.parentJobs.map(j => j.customer_job_id)).to.deep.equal([20, 21]);
      const entry = { billing_entity_id: 2, notes: 'Accounting' };
      expect(await _resolveCustomerJob(db, 1, 55, entry, { patterns: second, workDescId: 6 })).to.deep.equal({ jobId: 20 });
      const other = { ...entry, billing_entity_id: 3 };
      const pick = await _resolveCustomerJob(db, 1, 55, other, { patterns: neither, workDescId: 6 });
      expect(pick.jobId).to.equal(null);
      const error = await planPostingJob(db, { accountId: 1, customerId: 55, entry: other, pick }).catch(err => err);
      expect(error.holdReason).to.equal('no_matching_job');
   });
});
