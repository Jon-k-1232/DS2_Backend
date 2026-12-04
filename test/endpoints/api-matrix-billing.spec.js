'use strict';

const assert = require('node:assert/strict');
const { buildFakeDb } = require('./transactions/_fakeDb');
const { errorHandler } = require('../../src/serverResponses/errors');
const { validateLedgerInput } = require('../../src/utils/ledgerInput');
const { prepare } = require('../../src/endpoints/recurringCustomer/recurring-billing');
const recheck = require('../../src/endpoints/billingRules/recheck');

const routers = {
   payments: require('../../src/endpoints/payments/payments-router'),
   retainers: require('../../src/endpoints/retainer/retainer-router'),
   writeOffs: require('../../src/endpoints/writeOffs/writeOffs-router'),
   quotes: require('../../src/endpoints/quotes/quotes-router'),
   recurring: require('../../src/endpoints/recurringCustomer/recurringCustomer-router'),
   review: require('../../src/endpoints/billingReview/billingReview-router'),
   pending: require('../../src/endpoints/pendingPayments/pendingPayments-router'),
   invoices: require('../../src/endpoints/invoice/invoice-router'),
   aging: require('../../src/endpoints/accountsReceivable/accounts-receivable-router')
};

function fixture() {
   const db = buildFakeDb({
      customers: [{ customer_id: 1, account_id: 1 }, { customer_id: 2, account_id: 2 }, { customer_id: 3, account_id: 1 }],
      customer_jobs: [{ customer_job_id: 1, account_id: 1, customer_id: 1 }],
      customer_payments: [{ payment_id: 1, customer_id: 1, account_id: 1, payment_amount: -10 }],
      customer_retainers_and_prepayments: [{ retainer_id: 1, customer_id: 1, account_id: 1 }],
      customer_writeoffs: [{ writeoff_id: 1, account_id: 1, customer_id: 1 }],
      recurring_customers: [{ recurring_customer_id: 1, customer_id: 1, account_id: 1 }],
      billing_entities: [{ billing_entity_id: 2, account_id: 2 }]
   });
   db.from = name => db(name);
   return db;
}

// Run the real route stack after authentication and JSON parsing, without a socket.
function invoke(router, name, { body = {}, params = {}, query = {}, db = fixture() } = {}) {
   const route = routers[router].stack.find(l => l.route?.path.split('/')[1] === name).route;
   const handlers = route.stack.map(l => l.handle).filter(fn => !fn.allowedRoles);
   const req = { headers: {}, _body: true, app: { get: () => db }, user: { account_id: 1, user_id: 1, access_level: 'admin' },
      params: { accountID: '1', userID: '1', ...params }, query, body, get: () => undefined };
   return new Promise((resolve, reject) => {
      const res = { statusCode: 200, status(n) { this.statusCode = n; return this; },
         send(data) { resolve({ status: this.statusCode, data }); }, json(data) { this.send(data); } };
      function next(error) {
         if (error) return errorHandler(error, req, res, reject);
         const handler = handlers.shift();
         if (!handler) return reject(new Error('Route returned no response'));
         Promise.resolve(handler(req, res, next)).catch(next);
      }
      next();
   });
}

async function refused(router, name, args, status) {
   const result = await invoke(router, name, args);
   assert.equal(result.status, status, JSON.stringify(result.data));
   assert.ok(result.data.message);
   if (result.data.status !== undefined) assert.equal(result.data.status, status);
   return result.data;
}

describe('billing API matrix response contracts', () => {
   const forms = [
      ['payments', 'Payment', 'payment', { paymentID: 1, transactionDate: '2025-01-01' }],
      ['writeOffs', 'WriteOffs', 'writeOff', { writeoffID: 1, writeoffReason: 'Courtesy', selectedDate: '2025-01-01' }],
      ['retainers', 'Retainer', 'retainer', { retainerID: 1, typeOfHold: 'Retainer' }]
   ];
   for (const [router, resource, field, extra] of forms) {
      for (const verb of ['create', 'update']) {
         const call = (overrides, status) => refused(router, verb + resource, {
            body: { [field]: { customerID: 1, unitCost: 10, ...extra, ...overrides } }
         }, status);
         it(verb + resource + ' hides absent and foreign clients', async () => {
            const foreign = await call({ customerID: 2 }, 404);
            const absent = await call({ customerID: 99 }, 404);
            assert.deepEqual(foreign, absent);
            if (verb === 'update') await call({ customerID: 3 }, 409);
         });
         if (verb === 'create') {
            it(verb + resource + ' takes a negative entry as a credit but refuses zero, nonnumbers and sub-cents', async () => {
               for (const unitCost of [0, '-0.00', 'abc', '10.005', '-10.005', '-1e2']) await call({ unitCost }, 400);
               // Past validation, the foreign client is the refusal.
               for (const unitCost of [-10, '-12.50']) await call({ unitCost, customerID: 2 }, 404);
            });
         } else {
            it(verb + resource + ' requires positive entered money in cents', async () => {
               for (const unitCost of [-10, 0, '10.005']) await call({ unitCost }, 400);
            });
         }
         if (field === 'writeOff') it(verb + resource + ' checks the actual write-off reason', () => call({ writeoffReason: 'a'.repeat(51) }, 400));
         if (verb === 'update') it(verb + resource + ' requires an integer record ID', () => call({ [Object.keys(extra)[0]]: 2.5 }, 400));
      }
   }
   it('accepts positive integer and decimal retainer deposits and edits', () => {
      for (const update of [false, true]) for (const unitCost of [10, '12.50']) {
         validateLedgerInput({ customerID: 1, retainerID: 1, typeOfHold: 'Retainer', unitCost }, 'retainer', { update });
      }
   });
   it('allows a signed amount only on create', () => {
      const retainer = unitCost => ({ customerID: 1, retainerID: 1, typeOfHold: 'Retainer', unitCost });
      for (const unitCost of [-10, '-12.50', -99999999.99]) {
         validateLedgerInput(retainer(unitCost), 'retainer', { signedAmount: true });
         assert.throws(() => validateLedgerInput(retainer(unitCost), 'retainer'), { statusCode: 400 });
         assert.throws(() => validateLedgerInput(retainer(unitCost), 'retainer', { update: true, signedAmount: true }), { statusCode: 400 });
      }
      for (const unitCost of [0, -0, NaN, -Infinity, -100000000, -0.1 - 0.2, '-1.005', true, [-10]]) {
         assert.throws(() => validateLedgerInput(retainer(unitCost), 'retainer', { signedAmount: true }), { statusCode: 400 }, String(unitCost));
      }
   });
   for (const [router, name, field] of [
      ['payments', 'getSinglePayment', 'paymentID'], ['retainers', 'getSingleRetainer', 'retainerID'],
      ['retainers', 'deleteRetainer', 'retainerID'], ['writeOffs', 'getSingleWriteOff', 'writeOffID'],
      ['retainers', 'getActiveRetainers', 'customerID']
   ]) {
      it(name + ' distinguishes invalid IDs from absent records', async () => {
         for (const [value, status] of [['bad', 400], ['1.5', 400], ['99', 404], ['2', 404]]) {
            await refused(router, name, { params: { [field]: value } }, status);
         }
         if (name.startsWith('getSingle')) assert.equal((await invoke(router, name, { params: { [field]: '1' } })).status, 200);
      });
   }
   for (const [router, name, wrapper, idField] of [
      ['payments', 'reversePayment', 'payment', 'paymentID'], ['payments', 'deletePayment', 'payment', 'paymentID'],
      ['writeOffs', 'deleteWriteOffs', 'writeOff', 'writeoffID']
   ]) {
      it(name + ' requires an object with a valid ID', async () => {
         await refused(router, name, {}, 400);
         for (const [value, status] of [['bad', 400], [1.5, 400], [99, 404]]) {
            await refused(router, name, { body: { [wrapper]: { [idField]: value, reason: 'Returned' } } }, status);
         }
      });
   }
   it('limits the payment reversal reason', () => refused('payments', 'reversePayment', {
      body: { payment: { paymentID: 1, reason: 'a'.repeat(2001) } }
   }, 400));
   it('validates money before approving a pending payment', () => refused('pending', 'approve', {
      body: { pendingPaymentId: 9, payment: { transactionDate: '2025-01-02', customerID: 1, unitCost: -5 } }
   }, 400));
   for (const name of ['createQuote', 'updateQuote']) {
      it(name + ' checks the quote, client, and money before saving', async () => {
         await refused('quotes', name, {}, 400);
         const quote = { customer_id: 1, customer_job_id: 1, amount_quoted: 10, customer_quote_id: 1 };
         for (const customer_id of ['bad', 1.5, 2, 99]) await refused('quotes', name, {
            body: { quote: { ...quote, customer_id } }
         }, [2, 99].includes(customer_id) ? 404 : 400);
         for (const amount_quoted of ['bad', -5, 0, '1.005', 0.1 + 0.2, '1e2', null, true, [10]]) {
            await refused('quotes', name, { body: { quote: { ...quote, amount_quoted } } }, 400);
         }
      });
   }
   it('accepts a one-cent quote and a positive decimal form amount', async () => {
      const db = fixture();
      const quote = { customer_id: 1, customer_job_id: 1, amount_quoted: 0.01 };
      assert.equal((await invoke('quotes', 'createQuote', { db, body: { quote } })).status, 200);
      const [created] = db._store.customer_quotes;
      assert.equal(created.amount_quoted, 0.01);
      created.customer_quote_id = 1;
      const result = await invoke('quotes', 'updateQuote', {
         db, body: { quote: { ...quote, customer_quote_id: 1, amount_quoted: '12.50' } }
      });
      assert.equal(result.status, 200);
      assert.equal(db._store.customer_quotes[0].amount_quoted, 12.5);
   });
   it('checks the recurring client on update and preserves its owner', async () => {
      await refused('recurring', 'updateRecurringCustomer', {}, 400);
      for (const [customerID, status] of [['bad', 400], [1.5, 400], [2, 404], [99, 404], [3, 409]]) {
         await refused('recurring', 'updateRecurringCustomer', { body: { recurringCustomer: { customerID, recurringCustomerID: 1 } } }, status);
      }
   });
   it('limits the optional reason before preparing recurring charges', async () => {
      await assert.rejects(prepare({}, { body: { reason: 'x'.repeat(2001) } }), { statusCode: 400, message: /Reason/ });
   });
   it('requires a scoped entity for a filtered recheck', async () => {
      for (const dryRun of [true, false]) for (const entityId of [2, 99]) {
         await assert.rejects(recheck(fixture(), 1, 1, { entityId, dryRun, reason: 'Check lines' }), { statusCode: 404 });
      }
   });
   it('rejects malformed reviewed transaction IDs before lookup', async () => {
      for (const transactionID of ['bad', '1.5', '2147483648']) {
         await refused('review', 'transaction', { params: { transactionID }, body: { updates: { note: 'review' } } }, 400);
      }
   });
   it('requires an updates object before editing a reviewed transaction', async () => {
      for (const updates of [undefined, [], {}, 'text']) {
         const body = await refused('review', 'transaction', { params: { transactionID: '1' }, body: { updates } }, 400);
         assert.equal(body.message, 'updates must be a non-empty object.');
      }
   });
   it('returns 404 when the invoice to delete is absent', () => refused('invoices', 'deleteInvoice', { params: { invoiceID: '99' } }, 404));
   for (const [router, name] of [['pending','list'], ['aging','aging'], ['payments','getPayments'],
      ['invoices','getInvoicesPaginated'], ['writeOffs','getWriteOffs']]) {
      it(name + ' rejects a fractional page', () => refused(router, name, { query: { page: '1.5' } }, 400));
   }
});
