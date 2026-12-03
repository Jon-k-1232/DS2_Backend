const assert = require('assert').strict;
const { buildFakeDb } = require('./transactions/_fakeDb');
const { errorHandler } = require('../../src/serverResponses/errors');
const { restoreDataTypesUserOnCreate, restoreDataTypesUserOnUpdate } = require('../../src/endpoints/user/userObjects');
const routers = {
   jobs: require('../../src/endpoints/job/job-router'),
   jobCategories: require('../../src/endpoints/jobCategories/jobCategories-router'),
   jobTypes: require('../../src/endpoints/jobType/jobType-router'),
   transactions: require('../../src/endpoints/transactions/transactions-router'),
   workDescriptions: require('../../src/endpoints/workDescriptions/workDescriptions-router'),
   timesheets: require('../../src/endpoints/timesheets/timesheets-router')
};

const transaction = { transactionID: 9, customerID: 3, customerJobID: 4, selectedJobID: 4, loggedForUserID: 1,
   selectedGeneralWorkDescriptionID: 5, transactionType: 'Time', transactionDate: '2026-12-01',
   minutes: 7, quantity: 0.2, unitCost: 100, totalTransaction: 20 };
const dbFixture = () => buildFakeDb({
   customers: [{ account_id: 1, customer_id: 3 }, { account_id: 2, customer_id: 33 }],
   users: [{ account_id: 1, user_id: 1 }, { account_id: 2, user_id: 22 }],
   customer_transactions: [{ account_id: 1, customer_id: 3, transaction_id: 9 }],
   customer_jobs: [{ account_id: 1, customer_job_id: 4, customer_id: 3 }]
});

// Dispatch the authenticated request in process, including the actual router
// middleware and error handler, without opening an HTTP listener.
function request(resource, method, url, { body = {}, query = {}, db = dbFixture() } = {}) {
   const req = { method, url, headers: {}, body, query, app: { get: () => db },
      user: { account_id: 1, user_id: 1, access_level: 'Super Admin' } };
   return new Promise((resolve, reject) => {
      const res = { statusCode: 200, status(code) { this.statusCode = code; return this; },
         send(body) { resolve({ status: this.statusCode, body }); }, json(body) { this.send(body); } };
      routers[resource].handle(req, res, err => err ? errorHandler(err, req, res, reject) : reject(new Error('Route not found')));
   });
}

async function refused(response, status, pattern) {
   const result = await response;
   assert.equal(result.status, status, JSON.stringify(result.body));
   assert.match(result.body.message, pattern);
}

describe('API matrix request and response validation', () => {
   for (const [resource, name, field] of [['jobs', 'Job', 'job'], ['jobTypes', 'JobType', 'jobType'],
      ['jobCategories', 'JobCategory', 'jobCategory'], ['transactions', 'Transaction', 'transaction']]) {
      for (const [method, action] of [['POST', 'create'], ['PUT', 'update'], ...(resource === 'transactions' ? [['DELETE', 'delete']] : [])]) {
         it(`requires a ${field} object for ${action}${name}`, async () => {
            for (const value of [undefined, null, [], {}, 'text']) {
               await refused(request(resource, method, `/${action}${name}/1/1`, { body: { [field]: value } }), 400, /object/);
            }
         });
      }
   }

   for (const [method, action] of [['POST', 'create'], ['PUT', 'update']]) {
      it(`validates category IDs and description size on ${action}JobType`, async () => {
         const submit = patch => request('jobTypes', method, `/${action}JobType/1/1`, {
            body: { jobType: { jobTypeID: 1, customerJobCategory: 2, jobDescription: 'Bookkeeping', ...patch } }
         });
         for (const id of ['abc', 1.5, [2]]) await refused(submit({ customerJobCategory: id }), 400, /category/);
         await refused(submit({ jobDescription: 'x'.repeat(2001) }), 400, /2000 characters/);
      });

      it(`rejects malformed IDs and prices on ${action}Transaction`, async () => {
         const submit = patch => request('transactions', method, `/${action}Transaction/1/1`, { body: { transaction: { ...transaction, ...patch } } });
         for (const [key, message] of [['customerID', /client ID/], ['loggedForUserID', /employee ID/], ['selectedJobID', /job ID/]]) {
            for (const value of ['abc', 1.5, [1]]) await refused(submit({ [key]: value }), 400, message);
         }
         for (const [key, message] of [['unitCost', /Rate/], ['totalTransaction', /Transaction total/]]) {
            for (const value of ['abc', -0.01]) await refused(submit({ [key]: value }), 400, message);
         }
         await refused(submit({ quantity: 0.1, totalTransaction: 10 }), 400, /rounded up/);
         await refused(submit({ totalTransaction: 19 }), 400, /quantity times rate/);
      });
   }

   for (const mapUser of [restoreDataTypesUserOnCreate, restoreDataTypesUserOnUpdate]) {
      it(`validates employee rates in ${mapUser.name}`, () => {
         for (const field of ['billingRate', 'costRate']) {
            for (const value of ['abc', -1, [2], true]) {
               assert.throws(() => mapUser({ [field]: value }), { statusCode: 400, message: /rate/i });
            }
         }
         const mapped = mapUser({ billingRate: '25.50', costRate: 0 });
         assert.equal(mapped.billing_rate, 25.5);
         assert.equal(mapped.cost_rate, 0);
      });
   }

   it('returns 404 for missing or other-account catalog rows', async () => {
      const db = buildFakeDb({ customer_job_types: [{ account_id: 2, job_type_id: 22 }] });
      for (const [resource, action] of [['jobs', 'Job'], ['jobCategories', 'JobCategory'], ['jobTypes', 'JobType'],
         ['workDescriptions', 'WorkDescription']]) {
         await refused(request(resource, 'GET', `/getSingle${action}/22/1/1`, { db }), 404, /not found/i);
      }
   });

   it('refuses creating a transaction for an unknown or other-account client or employee', async () => {
      for (const [field, ids, message] of [['customerID', [33, 99], /client not found/i], ['loggedForUserID', [22, 99], /employee not found/i]]) {
         for (const id of ids) await refused(request('transactions', 'POST', '/createTransaction/1/1',
            { body: { transaction: { ...transaction, [field]: id } } }), 404, message);
      }
   });

   it('separates invalid client IDs from missing records on delete', async () => {
      for (const [id, status] of [['abc', 400], [1.5, 400], [33, 404], [99, 404]]) {
         const db = dbFixture();
         await refused(request('transactions', 'DELETE', '/deleteTransaction/1/1',
            { db, body: { transaction: { transactionID: 9, customerID: id } } }), status, /client ID|not found/i);
         assert.equal(db._store.customer_transactions.length, 1);
      }
   });

   it('also checks the client before a recurring transaction can be skipped', async () => {
      const db = buildFakeDb({ recurring_charge_occurrences: [{ account_id: 1, transaction_id: 9, customer_id: 3 }] });
      for (const [id, status] of [['abc', 400], [2.5, 400], [99, 404]]) {
         await refused(request('transactions', 'DELETE', '/deleteTransaction/1/1',
            { db, body: { transaction: { transactionID: 9, customerID: id } } }), status, /client ID|not found/i);
      }
   });

   it('refuses a staff change when the scoped mutation affects zero rows', async () => {
      const staff = require('../../src/endpoints/timeTrackerStaff/timeTrackerStaff-service');
      const db = buildFakeDb({ time_tracker_staff: [] });
      const missing = { status: 404, message: /staff member not found/i };
      await assert.rejects(staff.updateStatus(db, 1, 99, true), missing);
      await assert.rejects(staff.deleteById(db, 1, 99), missing);
   });

   it('checks both IDs on single transaction reads and preserves the matching row', async () => {
      for (const pair of ['abc/9', '1.5/9', '3/abc', '3/1.5']) {
         await refused(request('transactions', 'GET', `/getSingleTransaction/${pair}/1/1`), 400, /valid.*IDs/);
      }
      for (const pair of ['33/9', '99/9', '3/99']) {
         await refused(request('transactions', 'GET', `/getSingleTransaction/${pair}/1/1`), 404, /No matching transaction/);
      }
      const result = await request('transactions', 'GET', '/getSingleTransaction/3/9/1/1');
      assert.equal(result.status, 200);
      assert.equal(result.body.activeTransactionsData.transactionData[0].transaction_id, 9);
   });

   it('rejects impossible start and end dates on the employee transaction report', async () => {
      for (const dates of ['2026-02-31/2026-03-01', '2026-02-01/2026-02-29']) {
         await refused(request('transactions', 'GET', `/fetchEmployeeTransactions/${dates}/1/1`), 400, /valid.*dates/);
      }
   });

   for (const action of ['getTimesheetEntriesByUserID', 'getAllTimesheetsForEmployeeByUserID', 'fetchTimesheetsByMonth']) {
      it(`checks employee membership and pagination on ${action}`, async () => {
         for (const id of [22, 99]) await refused(request('timesheets', 'GET', `/${action}/${id}/1/1`), 404, /Employee not found/);
         await refused(request('timesheets', 'GET', `/${action}/1/1/1`, { query: { page: '1.5' } }), 400, /pagination/);
      });
   }

   it('rejects fractional pages on account-wide transaction and timesheet lists', async () => {
      for (const [resource, path] of [['transactions', 'getTransactions'], ['timesheets', 'getTimesheetEntries']]) {
         await refused(request(resource, 'GET', `/${path}/1/1`, { query: { page: '1.5' } }), 400, /pagination/);
      }
   });
});
