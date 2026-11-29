describe('job route mutation contracts',()=>{
const express = require('express');
const jobRouter = require('../../../src/endpoints/job/job-router');
const jobService = require('../../../src/endpoints/job/job-service');
const audit = require('../../../src/utils/auditContext');
const { buildFakeDb: rawFakeDb } = require('../transactions/_fakeDb');
const buildFakeDb = tables => rawFakeDb({ customer_job_types: [{ job_type_id: 1, account_id: 1 }, { job_type_id: 2, account_id: 1 }], ...tables });

before(()=>{jobService._h9OriginalPage=jobService.getJobsPage;jobService.getJobsPage=async(db)=>({jobs:(db._store.customer_jobs||[]).slice(0,20),totalCount:(db._store.customer_jobs||[]).length});});
after(()=>{jobService.getJobsPage=jobService._h9OriginalPage;delete jobService._h9OriginalPage;});
const ACCOUNT = 1;
const USER = 21;

const makeApp = db => {
   const app = express();
   app.set('db', db);
   app.use((req, res, next) => {
      req.user = { account_id: ACCOUNT, user_id: USER, access_level: 'admin' };
      next();
   });
   app.use('/job', jobRouter);
   return app;
};

// A job "family": root 501 plus two version rows created by
// updateRecentJobTotal as the total changed over time (502, 503 both point
// parent_job_id -> 501).
const jobFamily = () => [
   { customer_job_id: 501, account_id: ACCOUNT, customer_id: 100, parent_job_id: null, current_job_total: 0, job_type_id: 1 },
   { customer_job_id: 502, account_id: ACCOUNT, customer_id: 100, parent_job_id: 501, current_job_total: 100, job_type_id: 1 },
   { customer_job_id: 503, account_id: ACCOUNT, customer_id: 100, parent_job_id: 501, current_job_total: 250, job_type_id: 1 }
];

// A2 (2026-09 review): job create/update/delete now run under lockCustomerLedger,
// which needs a `customers` row for every customer id it locks.
const baseCustomers = () => [
   { customer_id: 100, account_id: ACCOUNT },
   { customer_id: 200, account_id: ACCOUNT }
];

const updateBody = overrides => ({
   customerJobID: 501,
   customerID: 100,
   jobTypeID: 1,
   currentJobTotal: 0,
   isJobComplete: false,
   isQuote: false,
   userID: USER,
   quoteAmount: 0,
   ...overrides
});

describe('job-router DELETE /deleteJob (family-aware guard)', () => {
   const del = (db, jobID) => supertest(makeApp(db)).delete(`/job/deleteJob/${jobID}/${ACCOUNT}/${USER}`).send({});

   it('deletes every row in the family when nothing references any of them', async () => {
      const db = buildFakeDb({ customer_jobs: jobFamily(), customer_transactions: [], customer_writeoffs: [], customer_payments: [], customers: baseCustomers() });

      const res = await del(db, 501); // delete via the root id

      expect(res.body.status).to.equal(200);
      expect(db._store.customer_jobs).to.have.lengthOf(0);
   });

   it('refuses when a transaction references a SIBLING VERSION row, not just the id that was clicked', async () => {
      // Deleting the ROOT (501); the only linked transaction points at a later
      // version (502) in the same family - the old per-id-only check missed this.
      const db = buildFakeDb({
         customer_jobs: jobFamily(),
         customer_transactions: [{ transaction_id: 1, account_id: ACCOUNT, customer_job_id: 502 }],
         customer_writeoffs: [],
         customer_payments: [],
         customers: baseCustomers()
      });

      const res = await del(db, 501);

      expect(res.status).to.equal(409);
      expect(res.body.status).to.equal(409);
      expect(res.body.message).to.match(/Transactions are linked/);
      // Refused - nothing in the family was deleted.
      expect(db._store.customer_jobs).to.have.lengthOf(3);
   });

   it('refuses when a write-off references any row in the family', async () => {
      const db = buildFakeDb({
         customer_jobs: jobFamily(),
         customer_transactions: [],
         customer_writeoffs: [{ writeoff_id: 1, account_id: ACCOUNT, customer_job_id: 503 }],
         customer_payments: [],
         customers: baseCustomers()
      });

      const res = await del(db, 501);

      expect(res.status).to.equal(409);
      expect(res.body.status).to.equal(409);
      expect(res.body.message).to.match(/Write offs are linked/);
      expect(db._store.customer_jobs).to.have.lengthOf(3);
   });

   it('refuses when a payment references any row in the family (previously not checked at all)', async () => {
      const db = buildFakeDb({
         customer_jobs: jobFamily(),
         customer_transactions: [],
         customer_writeoffs: [],
         customer_payments: [{ payment_id: 1, account_id: ACCOUNT, customer_job_id: 502 }],
         customers: baseCustomers()
      });

      const res = await del(db, 501);

      expect(res.status).to.equal(409);
      expect(res.body.status).to.equal(409);
      expect(res.body.message).to.match(/Payments are linked/);
      expect(db._store.customer_jobs).to.have.lengthOf(3);
   });

   it('deletes the whole family even when a non-root version id is the one requested', async () => {
      const db = buildFakeDb({ customer_jobs: jobFamily(), customer_transactions: [], customer_writeoffs: [], customer_payments: [], customers: baseCustomers() });

      const res = await del(db, 503); // delete via a version id, not the root

      expect(res.body.status).to.equal(200);
      expect(db._store.customer_jobs).to.have.lengthOf(0);
   });

   it('reports a clear error for a job that does not exist', async () => {
      const db = buildFakeDb({ customer_jobs: jobFamily(), customer_transactions: [], customer_writeoffs: [], customer_payments: [], customers: baseCustomers() });

      const res = await del(db, 999999);

      expect(res.status).to.equal(404);
      expect(res.body.status).to.equal(404);
      expect(res.body.message).to.match(/Job not found/);
   });
});

// A2 (2026-09 review): create/update/delete now run under the customer ledger
// lock (lockCustomerLedger), re-read the job under that lock, and keep every
// check + the family mutation itself inside the same transaction.
describe('job-router — ledger-serialized create/update (A2)', () => {
   describe('POST /createJob', () => {
      const create = (db, job) => supertest(makeApp(db)).post(`/job/createJob/${ACCOUNT}/${USER}`).send({ job });

      for (const [code, status] of [['P0409', 409], ['P0400', 400], ['P0403', 403], ['P0404', 404], ['JOB_BILLABILITY', 400]]) {
         it(`returns HTTP ${status} and the refusal message for ${code}`, async () => {
            const db = buildFakeDb({ customers: baseCustomers() });
            const message = 'The job change was refused.';
            db.transaction = async () => { throw Object.assign(new Error(message), { code }); };

            const res = await create(db, updateBody({}));

            expect(res.status).to.equal(status);
            expect(res.body).to.deep.equal({ status, message });
         });
      }

      for (const [code, message] of [['22003', 'A number is too large for this field.'], ['23514', 'A value is not allowed for this field.']]) {
         it(`returns HTTP 400 and a friendly message for Postgres ${code}`, async () => {
            const db = buildFakeDb({ customers: baseCustomers() });
            db.transaction = async () => { throw Object.assign(new Error('insert into "customer_jobs" - raw database text'), { code }); };

            const res = await create(db, updateBody({}));

            expect(res.status).to.equal(400);
            expect(res.body).to.deep.equal({ status: 400, message });
         });
      }

      it('uses an explicit statusCode before the trigger code', async () => {
         const db = buildFakeDb({ customers: baseCustomers() });
         const message = 'Job not found.';
         db.transaction = async () => { throw Object.assign(new Error(message), { statusCode: 404, code: 'P0409' }); };

         const res = await create(db, updateBody({}));

         expect(res.status).to.equal(404);
         expect(res.body).to.deep.equal({ status: 404, message });
      });

      it('a brand new job is always a family root — a client-supplied parentJobID cannot attach it to an existing family', async () => {
         const db = buildFakeDb({ customer_jobs: jobFamily(), customer_transactions: [], customer_writeoffs: [], customer_payments: [], customers: baseCustomers() });

         const res = await create(db, { customerID: 100, jobTypeID: 2, parentJobID: 501, currentJobTotal: 0, isJobComplete: false, isQuote: false, userID: USER, quoteAmount: 0 });

         expect(res.body.status).to.equal(200);
         const created = db._store.customer_jobs.find(j => j.job_type_id === 2);
         expect(created, 'the new job was written').to.exist;
         expect(created.parent_job_id).to.equal(null);
      });

      it('creates a non-billable job and returns the saved flag', async () => {
         const db = buildFakeDb({ customers: baseCustomers() });
         const res = await create(db, updateBody({ isBillable: false, reason: 'Flat fee' }));
         expect(res.body.status).to.equal(200);
         expect(res.body.changed.jobs[0].is_billable).to.equal(false);
         expect(db._store.customer_jobs[0].is_billable).to.equal(false);
      });

      it('records the non-billable create reason without authorizing an inactive-business insert', async () => {
         const db = buildFakeDb({ customers: baseCustomers() });
         await db.transaction(async trx => {
            const raw = trx.raw;
            const ledgerReasons = [];
            trx.raw = (sql, bindings) => {
               if (sql.includes("set_config('ds2.reason'")) ledgerReasons.push(bindings);
               return raw(sql, bindings);
            };
            const createJob = jobService.createJob;
            let insertReason;
            jobService.createJob = (...args) => {
               insertReason = audit.storage.getStore().reason;
               return createJob(...args);
            };
            try {
               const res = await create(trx, updateBody({ isBillable: false, reason: 'Flat fee' }));
               expect(res.body.status).to.equal(200);
               expect(insertReason).to.equal('Flat fee');
               expect(ledgerReasons).to.be.empty;
            } finally {
               jobService.createJob = createJob;
            }
         });
      });

      it('still refuses a duplicate job (same job_type_id + customer) inside the new lock/transaction wrapper', async () => {
         const db = buildFakeDb({ customer_jobs: jobFamily(), customer_transactions: [], customer_writeoffs: [], customer_payments: [], customers: baseCustomers() });

         const res = await create(db, { customerID: 100, jobTypeID: 1, currentJobTotal: 0, isJobComplete: false, isQuote: false, userID: USER, quoteAmount: 0 });

         expect(res.status).to.equal(409);
         expect(res.body).to.deep.equal({ status: 409, message: 'Duplicate job' });
         expect(db._store.customer_jobs).to.have.lengthOf(3);
      });
   });

   describe('PUT /updateJob', () => {
      const update = (db, job) => supertest(makeApp(db)).put(`/job/updateJob/${ACCOUNT}/${USER}`).send({ job });

      it('updates the family from a version, sets the audit reason and returns its unbilled billable line count', async () => {
         const other = { ...jobFamily()[0], customer_job_id: 504 };
         const jobs = [...jobFamily(), other].map(j => ({ ...j, is_billable: true, is_job_complete: false }));
         const db = buildFakeDb({ customer_jobs: jobs, customers: baseCustomers() });
         const countLines = jobService.countUnbilledBillableLines;
         const reason = 'Covered by the flat fee';
         jobService.countUnbilledBillableLines = async (trx, accountId, root) => {
            expect(trx.isTransaction).to.equal(true);
            expect(Number(accountId)).to.equal(ACCOUNT);
            expect(root).to.equal(501);
            expect(audit.storage.getStore().reason).to.equal(reason);
            return 2;
         };
         try {
            const res = await update(db, updateBody({ customerJobID: 502, isBillable: false, reason }));
            expect(res.body.status).to.equal(200);
            expect(res.body.changed.jobs[0]).to.include({ customer_job_id: 502, is_billable: false, unbilledBillableLineCount: 2 });
            expect(db._store.customer_jobs.map(j => j.is_billable)).to.deep.equal([false, false, false, true]);
         } finally {
            jobService.countUnbilledBillableLines = countLines;
         }
      });

      it('refuses a billability change without a valid reason and rolls back the edit', async () => {
         for (const reason of [undefined, '  ', 'ab', 'x'.repeat(501)]) {
            const jobs = jobFamily().map(j => ({ ...j, is_billable: true }));
            const db = buildFakeDb({ customer_jobs: jobs, customers: baseCustomers() });
            const res = await update(db, updateBody({ isBillable: false, reason }));
            expect(res.status).to.equal(400);
            expect(res.body).to.deep.equal({ status: 400, message: 'Provide a reason of 3–500 characters for changing job billability.' });
            expect(db._store.customer_jobs).to.deep.equal(jobs);
         }
      });

      it('reports a clear error when updating a job that does not exist', async () => {
         const db = buildFakeDb({ customer_jobs: jobFamily(), customer_transactions: [], customer_writeoffs: [], customer_payments: [], customers: baseCustomers() });

         const res = await update(db, updateBody({ customerJobID: 999999 }));

         expect(res.status).to.equal(404);
         expect(res.body.status).to.equal(404);
         expect(res.body.message).to.match(/Job not found/);
      });

      it('reassigning an unlinked job moves the WHOLE family to the new customer, not just the targeted row', async () => {
         const db = buildFakeDb({ customer_jobs: jobFamily(), customer_transactions: [], customer_writeoffs: [], customer_payments: [], customers: baseCustomers() });

         const res = await update(db, updateBody({ customerID: 200 }));

         expect(res.body.status).to.equal(200);
         expect(res.body.warning).to.match(/reassigned to a different customer/);
         expect(db._store.customer_jobs.map(j => j.customer_id)).to.deep.equal([200, 200, 200]);
      });

      it('refuses reassignment when a transaction is linked to any family member, leaving the whole family under the original customer', async () => {
         const db = buildFakeDb({
            customer_jobs: jobFamily(),
            customer_transactions: [{ transaction_id: 1, account_id: ACCOUNT, customer_job_id: 503 }],
            customer_writeoffs: [],
            customer_payments: [],
            customers: baseCustomers()
         });

         const res = await update(db, updateBody({ customerID: 200 }));

         expect(res.status).to.equal(409);
         expect(res.body.status).to.equal(409);
         expect(res.body.message).to.match(/transactions are linked/);
         expect(db._store.customer_jobs.map(j => j.customer_id)).to.deep.equal([100, 100, 100]);
      });

      it('rolls back the whole update — including an earlier completion-toggle write — if the final write fails', async () => {
         const db = buildFakeDb({ customer_jobs: jobFamily(), customer_transactions: [], customer_writeoffs: [], customer_payments: [], customers: baseCustomers() });
         const before = structuredClone(db._store.customer_jobs);
         const originalUpdateJob = jobService.updateJob;
         jobService.updateJob = async () => {
            throw new Error('simulated failure after the completion toggle');
         };

         try {
            const res = await update(db, updateBody({ isJobComplete: true }));
            expect(res.status).to.equal(500);
            expect(res.body).to.deep.equal({ status: 500, message: 'Unable to save job changes. Please try again.' });
            // toggleJobCompletion ran (in the same transaction) BEFORE the failing
            // updateJob call — its write must not have stuck.
            expect(db._store.customer_jobs).to.deep.equal(before);
         } finally {
            jobService.updateJob = originalUpdateJob;
         }
      });

      it('refuses with a concurrent-edit message when the job moved to a different customer between the two lock-window reads', async () => {
         // withJobLedger re-reads the job AFTER acquiring the lock and compares it
         // against the read it took BEFORE the lock. Simulate a concurrent writer
         // that reassigned the job in that window (e.g. another request's own
         // withJobLedger, which this test cannot literally interleave against a
         // synchronous fake db) by making the SECOND read disagree with the first.
         const db = buildFakeDb({ customer_jobs: jobFamily(), customer_transactions: [], customer_writeoffs: [], customer_payments: [], customers: baseCustomers() });
         const originalGetSingleJob = jobService.getSingleJob;
         let calls = 0;
         jobService.getSingleJob = async (...args) => {
            calls += 1;
            const rows = await originalGetSingleJob(...args);
            return calls === 2 && rows[0] ? [{ ...rows[0], customer_id: 999 }] : rows;
         };

         try {
            const res = await update(db, updateBody({}));
            expect(res.status).to.equal(409);
            expect(res.body.status).to.equal(409);
            expect(res.body.message).to.match(/changed while saving/);
         } finally {
            jobService.getSingleJob = originalGetSingleJob;
         }
      });
   });
});

});
