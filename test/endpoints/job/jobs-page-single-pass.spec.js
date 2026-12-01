'use strict';
// getJobsPage used to run the whole joined/aggregated query twice (a count, then the page). It now reads the total from
// the page query itself (count(*) OVER ()) and runs the count on its own only when the page is empty.
// Proof, without a database: the same real knex builders run through a recording runner, for the current implementation
// and for the frozen one (_getJobsPageReference.js, the code as of a794ba1). Both must compile the same page query
// (apart from the one added window column), the same count query, and return a deep-equal value.
// The same equivalence against Postgres, with real rows: test/integration/scenario-active-customer-jobs.integration.spec.js.
const knex = require('knex');
const jobService = require('../../../src/endpoints/job/job-service');
const { storage } = require('../../../src/utils/auditContext');
const { getJobsPageBefore } = require('./_getJobsPageReference');

const WINDOW = 'count(*) OVER () AS ds2_total_count, ';
const isCount = sql => /^select count\(\*\) as "count"/.test(sql);

// A knex whose queries are recorded and answered from `answer(compiled)`; nothing reaches a database.
const recording = answer => {
   const db = knex({ client: 'pg' }), seen = [];
   db.client.runner = q => ({ run: async () => { const compiled = q.toSQL(); seen.push({ sql: compiled.sql, bindings: compiled.bindings }); return answer(compiled); } });
   return { db, seen };
};
const row = (id, extra = {}) => ({ customer_job_id: id, account_id: 1, customer_id: 5, job_type_id: 2, job_description: `Type ${id}`,
   customer_job_category: 'Returns', customer_name: 'Dummy Client', total_transaction: '10.00', effective_billing_entity_id: 2, ...extra });

const withScope = (entityId, fn) => (entityId ? storage.run({ billingScope: true, billingEntityId: entityId }, fn) : fn());

const CASES = {
   'a client, current cycle (the endpoint under budget)': { limit: 100, offset: 0, customerId: '5', latest: true, currentCycle: true },
   'a client, latest versions': { limit: 100, offset: 0, customerId: '5', latest: true },
   'a client, filtered, sorted, paged': { limit: 20, offset: 40, customerId: '5', latest: true, currentCycle: true, searchTerm: 'tax', jobTypeId: 2, categoryId: 3, sort: 'created_at', direction: 'asc' },
   'the whole account': { limit: 20, offset: 0, latest: true },
   'every version (latest false)': { limit: 20, offset: 0, customerId: '5' }
};

describe('getJobsPage: one query for the page and its total', () => {
   for (const [label, options] of Object.entries(CASES)) {
      for (const entityId of [null, 2]) {
         describe(`${label}${entityId ? ', inside business 2' : ''}`, () => {
            const rows = [row(30), row(20), row(10)];
            const run = async () => {
               const before = recording(c => (isCount(c.sql) ? { count: '57' } : rows.map(r => ({ ...r }))));
               const after = recording(c => rows.map(r => ({ ...r, ds2_total_count: '57' })));
               return {
                  before, after,
                  expected: await withScope(entityId, () => getJobsPageBefore(before.db, 1, options)),
                  actual: await withScope(entityId, () => jobService.getJobsPage(after.db, 1, options))
               };
            };

            it('returns exactly the value the two-query implementation returned', async () => {
               const { expected, actual } = await run();
               expect(actual).to.deep.equal(expected);
               expect(actual.totalCount).to.equal(57);
               expect(actual.jobs).to.have.length(3);
               for (const job of actual.jobs) expect(job).to.not.have.property('ds2_total_count');
            });

            it('runs one query where it ran two, and that query is the old page query plus the window column', async () => {
               const { before, after } = await run();
               expect(before.seen).to.have.length(2);
               expect(after.seen).to.have.length(1);
               const [oldCount, oldPage] = before.seen;
               expect(isCount(oldCount.sql)).to.equal(true);
               expect(after.seen[0].sql).to.include(WINDOW);
               expect(after.seen[0].sql.replace(WINDOW, '')).to.equal(oldPage.sql);
               expect(after.seen[0].bindings).to.deep.equal(oldPage.bindings);
            });
         });
      }
   }

   describe('an empty page', () => {
      // No row to carry the window count: no match at all, or an offset past the last row. The count query runs alone.
      const options = { ...CASES['a client, current cycle (the endpoint under budget)'], offset: 200 };
      for (const total of ['0', '57']) {
         it(`falls back to the count query and reports ${total} like before`, async () => {
            const before = recording(c => (isCount(c.sql) ? { count: total } : []));
            const after = recording(c => (isCount(c.sql) ? { count: total } : []));
            const expected = await getJobsPageBefore(before.db, 1, options);
            const actual = await jobService.getJobsPage(after.db, 1, options);
            expect(actual).to.deep.equal({ jobs: [], totalCount: Number(total) });
            expect(actual).to.deep.equal(expected);
            expect(after.seen).to.have.length(2);
            // The count is the old count, byte for byte: built before the page's select, order and limit were added to the builder.
            const count = after.seen.find(q => isCount(q.sql)), oldCount = before.seen.find(q => isCount(q.sql));
            expect(count).to.deep.equal(oldCount);
            expect(count.sql).to.not.match(/offset|order by/);
         });
      }
   });

   it('takes the total from the first row, not from the number of rows on the page', async () => {
      const { db } = recording(() => [row(2, { ds2_total_count: '1234' }), row(1, { ds2_total_count: '1234' })]);
      const page = await jobService.getJobsPage(db, 1, { limit: 2, offset: 0, customerId: '5', latest: true, currentCycle: true });
      expect(page.totalCount).to.equal(1234);
      expect(page.jobs.map(j => j.customer_job_id)).to.deep.equal([2, 1]);
   });

   it('still rejects an unknown sort column before running anything', async () => {
      const { db, seen } = recording(() => []);
      let thrown = null;
      try { await jobService.getJobsPage(db, 1, { sort: 'created_by; drop table customer_jobs' }); } catch (e) { thrown = e; }
      expect(thrown && thrown.statusCode).to.equal(400);
      expect(seen).to.have.length(0);
   });
});
