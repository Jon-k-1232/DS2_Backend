const express = require('express');
const billingReviewRouter = require('../../../src/endpoints/billingReview/billingReview-router');
const billingReviewService = require('../../../src/endpoints/billingReview/billingReview-service');
const { ERRORS, MESSAGES } = require('../../../src/endpoints/billingReview/cascadeEdit');
const { buildStubDb } = require('./_stubDb');

const ACCOUNT = 9001;

const makeApp = db => {
   const app = express();
   app.set('db', db);
   app.use((req, res, next) => {
      req.user = { account_id: ACCOUNT, user_id: 7, access_level: 'admin' };
      next();
   });
   app.use('/billing-review', billingReviewRouter);
   return app;
};

const ledgerDb = (invoiceOverrides = {}) =>
   buildStubDb({
      customer_transactions: [
         {
            transaction_id: 1,
            account_id: ACCOUNT,
            customer_id: 100,
            customer_job_id: 200,
            customer_invoice_id: 300,
            retainer_id: null,
            general_work_description_id: 50,
            transaction_date: '2026-04-15',
            quantity: '1.00',
            unit_cost: '100.00',
            total_transaction: '100.00',
            is_transaction_billable: true,
            note: ''
         }
      ],
      customer_invoices: [
         {
            customer_invoice_id: 300,
            parent_invoice_id: null,
            account_id: ACCOUNT,
            customer_id: 100,
            invoice_number: 'INV-2026-00300',
            invoice_date: '2026-04-30',
            total_payments: '0.00',
            total_charges: '100.00',
            total_amount_due: '100.00',
            remaining_balance_on_invoice: '100.00',
            is_invoice_paid_in_full: false,
            created_at: new Date('2026-04-30T18:00:00Z'),
            start_date: '2026-04-01',
            end_date: '2026-04-30',
            notes: null,
            ...invoiceOverrides
         }
      ],
      customer_jobs: [{ customer_job_id: 200, account_id: ACCOUNT, customer_id: 100 }],
      customers: [
         { customer_id: 100, account_id: ACCOUNT },
         { customer_id: 999, account_id: ACCOUNT }
      ],
      customer_general_work_descriptions: [],
      ai_reviewer_corrections: [],
      ai_category_training_examples: []
   });

describe('billingReview-router', () => {
   describe('read filters', () => {
      const dates = { start: '2026-09-01', end: '2026-09-07' };
      const original = {};
      let calls;
      beforeEach(() => {
         calls = [];
         for (const name of ['listConsolidatedTransactions', 'listPendingHeldEntries', 'invoiceAnomalyCheck']) {
            original[name] = billingReviewService[name];
            billingReviewService[name] = async (db, accountId, filters) => {
               calls.push({ name, filters });
               return {};
            };
         }
      });
      afterEach(() => Object.assign(billingReviewService, original));

      const get = (route, query) => supertest(makeApp({})).get(`/billing-review/${route}/${ACCOUNT}/7`).query(query);
      for (const route of ['weekly', 'pending', 'pre-invoice']) {
         const required = route === 'pending' ? {} : dates;
         const ids = route === 'pre-invoice' ? ['customerId'] : ['customerId', 'employeeUserId', 'workDescId'];
         for (const key of ids) {
            it(`${route} refuses a malformed ${key} before reading any data`, async () => {
               for (const value of ['abc', '0', '-1', '2.5', '2147483648', ['1', '2']]) {
                  const res = await get(route, { ...required, [key]: value });
                  expect(res.status).to.equal(400);
                  expect(res.body).to.deep.equal({ message: key === 'customerId' ? 'Invalid client ID.' : `Invalid ${key}.` });
               }
               expect(calls).to.be.empty;
            });
         }
      }

      for (const [route, required, invalid] of [
         ['weekly', dates, [{ page: '2x' }, { limit: '1.5' }, { billableOnly: 'yes' }, { aiConfMin: 'NaN' },
            { end: '2026-09-31' }, { limit: '501' }, { jobContains: ['a', 'b'] }]],
         ['pending', {}, [{ page: '0' }, { limit: '501' }, { ai_conf_min: '1.2' }, { date_start: 'tomorrow' },
            { entity_equals: { id: 1 } }]],
         ['pre-invoice', { ...dates, customerId: '1' }, [{ customerId: '' }, { start: '2026-02-30' }, { end: '2026-08-01' }]]
      ]) {
         it(`${route} refuses invalid filter values`, async () => {
            for (const query of invalid) {
               const res = await get(route, { ...required, ...query });
               expect(res.status, JSON.stringify(query)).to.equal(400);
               expect(res.body.message).to.be.a('string');
            }
            expect(calls).to.be.empty;
         });
      }

      for (const [route, query, limit] of [['weekly', dates, 200], ['pending', {}, 50]]) {
         it(`${route} treats empty optional values like omitted values and accepts unknown sorts`, async () => {
            const filters = route === 'pending'
               ? { ai_conf_min: '', entity_equals: '', date_start: '' }
               : { aiConfMin: '', jobContains: '', billableOnly: '' };
            await get(route, query).expect(200);
            await get(route, { ...query, ...filters, page: '', limit: '', customerId: '', employeeUserId: '',
               workDescId: '', sortField: '', sortDirection: '' }).expect(200);
            expect(calls[1].filters).to.deep.equal(calls[0].filters);
            await get(route, { ...query, sortField: 'unmapped', sortDirection: 'unknown' }).expect(200);
         });

         it(`${route} preserves defaults and passes valid numeric filters`, async () => {
            await get(route, query).expect(200);
            expect(calls[0].filters).to.include({ page: 1, limit, customerId: null, employeeUserId: null, workDescId: null });
            await get(route, { ...query, page: '2', limit: '3', customerId: '10', employeeUserId: '11', workDescId: '12' }).expect(200);
            expect(calls[1].filters).to.include({ page: 2, limit: 3, customerId: 10, employeeUserId: 11, workDescId: 12 });
         });
      }

      it('pre-invoice hides a driver error even when the first read succeeds', async () => {
         billingReviewService.invoiceAnomalyCheck = async () => { throw new Error('select * from private_table'); };
         const res = await get('pre-invoice', { ...dates, customerId: '7' });
         expect(calls[0].filters.customerId).to.equal(7);
         expect(res.status).to.equal(500);
         expect(res.body).to.deep.equal({ status: 500, message: 'Unable to load billing review data.' });
      });
   });

   it('refuses an invalid create-and-post job type without changing the entry', async () => {
      const db = buildStubDb({ timesheet_entries: [{ timesheet_entry_id: 21, account_id: ACCOUNT, is_processed: false }] });
      const flag = process.env.TIME_TRACKER_AI_FEATURE_FLAG;
      process.env.TIME_TRACKER_AI_FEATURE_FLAG = 'on';
      try {
         const res = await supertest(makeApp(db)).post(`/billing-review/create-job-and-post/21/${ACCOUNT}/7`).send({ jobTypeId: -2 });
         expect(res.status).to.equal(400);
         expect(res.body).to.deep.equal({ status: 400, message: 'Choose a valid entry and job type.' });
         expect(db._calls.queries).to.have.length(0);
      } finally {
         if (flag == null) delete process.env.TIME_TRACKER_AI_FEATURE_FLAG;
         else process.env.TIME_TRACKER_AI_FEATURE_FLAG = flag;
      }
   });

   describe('PUT /transaction/:transactionID (cascade edit)', () => {
      const put = (db, body) => supertest(makeApp(db)).put(`/billing-review/transaction/1/${ACCOUNT}/7`).send(body);

      it('200 + side effects on a delta edit', async () => {
         const res = await put(ledgerDb(), { updates: { total_transaction: 150 } });
         expect(res.status).to.equal(200);
         expect(res.body.sideEffects.find(s => s.type === 'invoice_recalculated')).to.include({ delta: 50, remainingBalance: 150 });
      });

      it('409 with the rolled-forward guidance for an absorbed statement', async () => {
         const res = await put(ledgerDb({ notes: '[absorbed_by:INV-2026-00400@2026-05-31]' }), { updates: { total_transaction: 150 } });
         expect(res.status).to.equal(409);
         expect(res.body).to.include({ code: ERRORS.INVOICE_LOCKED, message: MESSAGES.ABSORBED, invoiceId: 300, invoiceNumber: 'INV-2026-00300' });
      });

      it('400 job_required_for_customer_change with a readable message', async () => {
         const res = await put(ledgerDb(), { updates: { customer_id: 999 }, confirmCustomerChange: true });
         expect(res.status).to.equal(400);
         expect(res.body).to.include({ code: ERRORS.JOB_REQUIRED_FOR_CUSTOMER_CHANGE, message: MESSAGES.JOB_MISSING_FOR_CUSTOMER_CHANGE, field: 'customer_job_id' });
      });

      it("treats confirmCustomerChange: 'false' (string) as NOT confirmed", async () => {
         const res = await put(ledgerDb(), { updates: { customer_id: 999 }, confirmCustomerChange: 'false' });
         expect(res.status).to.equal(409);
         expect(res.body.code).to.equal(ERRORS.CUSTOMER_CHANGE_NEEDS_CONFIRM);
      });

      it('400 invalid_field_value for a blank amount', async () => {
         const res = await put(ledgerDb(), { updates: { quantity: null } });
         expect(res.status).to.equal(400);
         expect(res.body).to.include({ code: ERRORS.INVALID_FIELD_VALUE, field: 'quantity' });
      });

      it('500s never echo a raw driver error code, and fall back to a generic message', async () => {
         const db = ledgerDb();
         const failing = name => {
            const b = db(name);
            b.first = async () => {
               const e = new Error('select * from private_table - terminating connection');
               e.code = '57P01'; // pg admin_shutdown
               throw e;
            };
            return b;
         };
         failing.transaction = db.transaction;
         const res = await put(failing, { updates: { note: 'x' } });
         expect(res.status).to.equal(500);
         expect(res.body).to.deep.equal({ message: 'The transaction could not be updated.' });
      });
   });

   describe('POST /reprocess-with-overrides/:entryID', () => {
      let real;
      const prevFlag = process.env.TIME_TRACKER_AI_FEATURE_FLAG;
      beforeEach(() => {
         real = billingReviewService.reprocessHeldEntryWithOverrides;
         process.env.TIME_TRACKER_AI_FEATURE_FLAG = 'on';
      });
      afterEach(() => {
         billingReviewService.reprocessHeldEntryWithOverrides = real;
         if (prevFlag === undefined) delete process.env.TIME_TRACKER_AI_FEATURE_FLAG;
         else process.env.TIME_TRACKER_AI_FEATURE_FLAG = prevFlag;
      });

      it('409 when the entry was already applied', async () => {
         billingReviewService.reprocessHeldEntryWithOverrides = async () => {
            throw Object.assign(new Error('This time entry was already applied as transaction #900.'), { code: 'ENTRY_ALREADY_APPLIED', transactionId: 900 });
         };
         const res = await supertest(makeApp(buildStubDb())).post(`/billing-review/reprocess-with-overrides/21/${ACCOUNT}/7`).send({ overrides: {} });
         expect(res.status).to.equal(409);
         expect(res.body).to.include({ code: 'ENTRY_ALREADY_APPLIED', transactionId: 900, decision: 'error' });
      });
   });

   describe('PUT /:entryID (manual apply)', () => {
      let real;
      beforeEach(() => {
         real = billingReviewService.applyHeldEntry;
      });
      afterEach(() => {
         billingReviewService.applyHeldEntry = real;
      });

      it('400 INVALID_FIELD passes the field + message through', async () => {
         billingReviewService.applyHeldEntry = async () => {
            throw Object.assign(new Error('Duration must be greater than zero minutes.'), { code: 'INVALID_FIELD', field: 'duration_minutes' });
         };
         const res = await supertest(makeApp(buildStubDb())).put(`/billing-review/11/${ACCOUNT}/7`).send({});
         expect(res.status).to.equal(400);
         expect(res.body).to.include({ code: 'INVALID_FIELD', field: 'duration_minutes', message: 'Duration must be greater than zero minutes.' });
      });

      it('500 hides unexpected errors behind clientSafeMessage', async () => {
         billingReviewService.applyHeldEntry = async () => {
            throw new Error('');
         };
         const res = await supertest(makeApp(buildStubDb())).put(`/billing-review/11/${ACCOUNT}/7`).send({});
         expect(res.status).to.equal(500);
         expect(res.body.message).to.equal('The held entry could not be applied.');
      });

      // C5-2 (DEFECT fix): the actor passed to applyHeldEntry() must be the
      // AUTHENTICATED caller (req.user.user_id, fixed at 7 by makeApp above),
      // never the URL :userID — which a real caller could name as anyone.
      // makeApp's req.user.user_id (7) is intentionally left DIFFERENT from
      // the URL's :userID (99, a "worker"/forged id) below, and the stub
      // captures whichever value the route actually forwarded.
      it("records the AUTHENTICATED caller as the actor, never the URL :userID (worker id 99 != authenticated id 7)", async () => {
         let capturedActor = null;
         billingReviewService.applyHeldEntry = async (db, accountId, entryId, edits, editingUserId) => {
            capturedActor = editingUserId;
            return { transaction_id: 500 };
         };
         const res = await supertest(makeApp(buildStubDb())).put(`/billing-review/11/${ACCOUNT}/99`).send({});
         expect(res.status).to.equal(200);
         expect(capturedActor, 'actor forwarded to the service').to.equal(7);
         expect(capturedActor).to.not.equal(99);
      });
   });
});
