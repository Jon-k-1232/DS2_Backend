'use strict';
// GET /jobs/getActiveCustomerJobs/:accountID/:userID/:customerID against Postgres: the response must be byte-identical
// to the one the two-query getJobsPage produced (test/endpoints/job/_getJobsPageReference.js, the code as of a794ba1,
// swapped in for jobService.getJobsPage; the route calls it through the module object).
// The same equivalence without a database, on the compiled SQL: test/endpoints/job/jobs-page-single-pass.spec.js.
// Needs the clean-room scenario database, like the other scenario specs. Dummy names only.
//
// Data: a client with a long job history (every change of a job's total is a new version row), work in two businesses
// and a statement already issued (billed lines total zero for the cycle but their versions still list); a client whose
// jobs have no work; a client with no jobs at all; a client deactivated after it had work.
const { Scenario, ok, expect } = require('./_scenario');
const jobService = require('../../src/endpoints/job/job-service');
const { getJobsPageBefore } = require('../endpoints/job/_getJobsPageReference');

describe('GET /jobs/getActiveCustomerJobs: the single-query page against the frozen two-query page', function () {
   this.timeout(300000);
   const s = new Scenario();
   const clients = {};
   let entities;

   before(async () => {
      await s.boot();
      const base = await s.db('billing_entities').where({ account_id: 1, is_default: true }).first();
      const second = ok(await s.post('/billing-entities', { name: 'Jobs Advisory', legal_name: 'Jobs Advisory', invoice_prefix: 'JBA', reason: 'Jobs page equivalence' })).entity;
      entities = [base.billing_entity_id, second.billing_entity_id];

      const x = clients.history = await s.customer('Jobs History');
      const root1 = await s.job(x, 1), root2 = await s.job(x, 2);
      for (let i = 1; i <= 4; i++) await s.work(x, root1, 10 * i);
      await s.finalize([x]);                                   // its first lines are now billed
      for (let i = 1; i <= 6; i++) await s.work(x, i % 2 ? root1 : root2, 7 * i);
      for (let i = 1; i <= 3; i++) await s.work(x, root1, 5 * i, { entityId: second.billing_entity_id });
      await s.work(x, root2, 12, { isTransactionBillable: false });

      const idle = clients.idle = await s.customer('Jobs Idle');   // jobs, no work at all
      await s.job(idle, 1);
      clients.none = await s.customer('Jobs None');                // no jobs
      const gone = clients.inactive = await s.customer('Jobs Inactive');
      await s.work(gone, await s.job(gone, 1), 9);
      await s.db('customers').where({ account_id: 1, customer_id: gone.id }).update({ is_customer_active: false });
   });
   after(async () => { await s.close(); });

   const queries = () => {
      const [a, b] = entities;
      return [
         'limit=100&currentCycle=true', `limit=100&entityId=${a}&currentCycle=true`, `limit=100&entityId=${b}&currentCycle=true`,
         `limit=2&page=2&entityId=${a}&currentCycle=true`, 'limit=2&page=99&currentCycle=true', `limit=2&page=99&entityId=${b}&currentCycle=true`,
         'limit=1&currentCycle=true&search=Jobs', 'limit=100&currentCycle=false',
         'limit=100', `limit=100&entityId=${a}`, `limit=100&entityId=${b}`, 'limit=1&page=2', 'limit=3&sort=created_at&direction=asc&currentCycle=true',
         'limit=100&currentCycle=true&jobTypeId=1', 'limit=100&currentCycle=true&jobTypeId=999999'
      ];
   };
   const call = async (customer, query) => {
      const res = await s.get(`/jobs/getActiveCustomerJobs/1/1/${customer.id}?${query}`);
      return { status: res.status, body: res.body, text: res.text };
   };

   it('answers every client and query exactly as the frozen implementation does', async () => {
      const compared = [];
      for (const [name, customer] of Object.entries(clients)) {
         for (const query of queries()) {
            const current = await call(customer, query);
            const original = jobService.getJobsPage;
            let reference;
            try {
               jobService.getJobsPage = getJobsPageBefore;
               reference = await call(customer, query);
            } finally { jobService.getJobsPage = original; }
            expect(current.status, `${name} ?${query}`).to.equal(reference.status);
            expect(current.body, `${name} ?${query}`).to.deep.equal(reference.body);
            expect(current.text, `${name} ?${query} (bytes)`).to.equal(reference.text);
            compared.push({ name, query, jobs: (current.body.activeCustomerJobData || { activeCustomerJobs: [] }).activeCustomerJobs.length, status: current.status });
         }
      }
      // Not vacuous: the long history lists several versions, the empty clients list none, and a page past the end is empty.
      const pick = (name, query) => compared.find(c => c.name === name && c.query === query);
      expect(pick('history', 'limit=100&currentCycle=true').jobs).to.be.at.least(2);   // two job roots with work, plus any versions it created
      expect(pick('history', 'limit=2&page=99&currentCycle=true').jobs).to.equal(0);
      expect(pick('idle', 'limit=100&currentCycle=true').jobs).to.equal(0);
      expect(pick('none', 'limit=100').jobs).to.equal(0);
      expect(compared.every(c => c.status === 200)).to.equal(true);
   });

   it('reports the full total while paging, and for an empty page past the end', async () => {
      const all = (await call(clients.history, 'limit=100&currentCycle=true')).body.activeCustomerJobData;
      expect(all.pagination.totalItems).to.equal(all.activeCustomerJobs.length);
      expect(all.pagination.totalItems).to.be.at.least(2);
      const paged = (await call(clients.history, 'limit=1&page=1&currentCycle=true')).body.activeCustomerJobData;
      expect(paged.activeCustomerJobs).to.have.length(1);
      expect(paged.pagination.totalItems).to.equal(all.pagination.totalItems);
      // No row on the page to carry the total: the count query answers.
      const past = (await call(clients.history, 'limit=1&page=99&currentCycle=true')).body.activeCustomerJobData;
      expect(past.activeCustomerJobs).to.deep.equal([]);
      expect(past.pagination.totalItems).to.equal(all.pagination.totalItems);
   });
});
