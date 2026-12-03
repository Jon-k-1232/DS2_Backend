'use strict';
const assert = require('assert').strict;
const fs = require('fs');
const path = require('path');
const dayjs = require('dayjs');
const { buildFakeDb } = require('../transactions/_fakeDb');
const { buildStubDb } = require('../billingReview/_stubDb');
const { billingDateToday } = require('../../../src/endpoints/invoice/billingDate');
const { validateLedgerInput, assertPaymentDateNotFuture, assertPaymentReference, PAYMENT_REFERENCE_MAX } = require('../../../src/utils/ledgerInput');
const { updatePaymentCore, createPaymentCore } = require('../../../src/endpoints/payments/payment-logic');
const { sha } = require('../../../src/endpoints/billingEntities/entities-service');
const pendingRouter = require('../../../src/endpoints/pendingPayments/pendingPayments-router');
const { restoreDataTypesPaymentsTableOnUpdate } = require('../../../src/endpoints/payments/paymentsObjects');
const router = require('../../../src/endpoints/payments/payments-router');
const receipts = require('../../../src/endpoints/payments/receipts-service');

// Audit a3a-D2 (future-dated payment) and a3a-D5 (reference longer than the payment column).
const today = billingDateToday();
const tomorrow = dayjs(today).add(1, 'day').format('YYYY-MM-DD');
const yesterday = dayjs(today).subtract(1, 'day').format('YYYY-MM-DD');

describe('payment date may not be after today (America/Phoenix)', () => {
   it('refuses a later day with a 400 input-validation error that names the future', () => {
      assert.throws(() => assertPaymentDateNotFuture(tomorrow), err => err.statusCode === 400 && err.inputValidation === true && /future/i.test(err.message));
      assert.throws(() => assertPaymentDateNotFuture(`${tomorrow}T00:00:00.000Z`), { statusCode: 400 });
   });
   it('accepts today and earlier days, using the written calendar day of an ISO timestamp', () => {
      for (const value of [today, yesterday, `${today}T23:59:59.000-07:00`, '2020-01-01']) assertPaymentDateNotFuture(value);
   });
   it('refuses a future date when a payment is created and still allows an update to omit the date', () => {
      assert.throws(() => validateLedgerInput({ unitCost: 500, customerID: 2, transactionDate: tomorrow }, 'payment'), { statusCode: 400, message: /future/i });
      validateLedgerInput({ unitCost: 500, customerID: 2, transactionDate: today }, 'payment');
      validateLedgerInput({ paymentID: 3, unitCost: 500, customerID: 2, transactionDate: tomorrow }, 'payment', { update: true });
   });
});

describe('payment reference is limited to the column size', () => {
   it('matches the varchar limit of customer_payments.payment_reference_number in the baseline migration', () => {
      const sql = fs.readFileSync(path.join(__dirname, '../../../migrations/tables.sql'), 'utf8');
      const match = /CREATE TABLE customer_payments\([\s\S]*?payment_reference_number varchar\((\d+)\)/.exec(sql);
      assert.ok(match, 'column definition found');
      assert.equal(PAYMENT_REFERENCE_MAX, Number(match[1]));
   });
   it('accepts the limit and refuses one character more, counting characters rather than bytes', () => {
      assertPaymentReference('A'.repeat(PAYMENT_REFERENCE_MAX));
      assertPaymentReference('é'.repeat(PAYMENT_REFERENCE_MAX));
      assertPaymentReference(null);
      assertPaymentReference(undefined);
      assert.throws(() => assertPaymentReference('B'.repeat(PAYMENT_REFERENCE_MAX + 1)), err => err.statusCode === 400 && err.inputValidation === true && new RegExp(`at most ${PAYMENT_REFERENCE_MAX} characters`).test(err.message));
   });
});

describe('receipt reference (POST /payments/receipts)', () => {
   const key = '11111111-1111-4111-8111-111111111111';
   const freshKey = '22222222-2222-4222-8222-222222222222';
   const canonical = value => Array.isArray(value) ? value.map(canonical) : value && typeof value === 'object' ? Object.fromEntries(Object.keys(value).sort().map(k => [k, canonical(value[k])])) : value;
   const bodyOf = (reference, extra = {}) => ({ customerId: 2, entityId: 3, amount: '10.00', date: today, method: 'check', reference, allocations: [], ledgerFingerprint: 'f', ...extra });
   const stored = { receipt: { receipt_id: 9 }, message: 'stored' };
   // A database holding one saved receive_payment request per body in `saved`.
   function fixture(saved = []) {
      return buildStubDb({
         'public.accounts': [{ account_id: 1 }],
         'public.billing_entities': [{ account_id: 1, billing_entity_id: 3, active: true }],
         customers: [{ account_id: 1, customer_id: 2 }],
         financial_requests: saved.map(body => ({ account_id: 1, operation: 'receive_payment', idempotency_key: key, input_hash: sha(JSON.stringify(canonical(body))), response: stored })),
         payment_receipts: []
      }, () => ({ rows: [] }));
   }
   const create = (db, body, idempotencyKey = key) => receipts.create(db, { accountId: 1, actorId: 1, key: idempotencyKey, body });

   it('refuses 101 characters straight away, naming the 50-character limit, before any database access', async () => {
      await assert.rejects(receipts.create({}, { accountId: 1, actorId: 1, body: bodyOf('B'.repeat(101)) }), { statusCode: 400, message: /Reference supports at most 50 characters/ });
      // 51 emoji are 102 UTF-16 units, so they too were never storable; 50 emoji count as 50 characters.
      await assert.rejects(receipts.create({}, { accountId: 1, actorId: 1, body: bodyOf('😀'.repeat(51)) }), { statusCode: 400, message: /at most 50 characters/ });
   });
   it('answers an exact retry of a saved receipt with the stored response, even when its reference has 51-100 characters', async () => {
      for (const reference of ['A'.repeat(50), 'B'.repeat(51), 'C'.repeat(100), `  ${'D'.repeat(60)}  `, '😀'.repeat(50)]) {
         const body = bodyOf(reference);
         assert.deepEqual(await create(fixture([body]), body), stored, `${[...reference.trim()].length} characters`);
      }
   });
   it('refuses a new key for a 51-100 character reference with 400 and saves nothing', async () => {
      for (const reference of ['B'.repeat(51), 'C'.repeat(100)]) {
         const body = bodyOf(reference), db = fixture([body]);
         await assert.rejects(create(db, body, freshKey), { statusCode: 400, message: /Reference supports at most 50 characters/ });
         assert.equal(db._store.payment_receipts.length, 0);
         assert.equal(db._store.financial_requests.length, 1);
      }
   });
   it('still treats a changed body under a used key as a conflict', async () => {
      const saved = bodyOf('B'.repeat(60));
      await assert.rejects(create(fixture([saved]), bodyOf('B'.repeat(60), { amount: '11.00' })), { statusCode: 409 });
   });
   it('keeps trimming and requiredness: blank check reference refused, cash may omit it', async () => {
      await assert.rejects(create(fixture(), bodyOf('   ')), { statusCode: 400, message: /Reference is required/ });
      await assert.rejects(create(fixture(), bodyOf(undefined)), { statusCode: 400, message: /Reference is required/ });
      await assert.rejects(create(fixture(), bodyOf(5)), { statusCode: 400, message: /Reference is required/ });
      for (const reference of [undefined, null, '  ']) {
         const body = bodyOf(reference, { method: 'cash' });
         assert.deepEqual(await create(fixture([body]), body), stored);
      }
   });
});

describe('approving a pending payment', () => {
   const route = pendingRouter.stack.find(layer => layer.route?.path === '/approve/:accountID/:userID' && layer.route.methods.post).route;
   async function approve(db, payment) {
      const res = { status(code) { this.statusCode = code; return this; }, send(value) { this.body = value; } };
      await route.stack[route.stack.length - 1].handle({ app: { get: () => db }, params: { accountID: '1' }, user: { user_id: 7 }, body: { pendingPaymentId: 5, payment } }, res);
      return res;
   }
   const form = transactionDate => ({ customerID: 2, selectedInvoiceID: 5, unitCost: 500, formOfPayment: 'check', paymentReferenceNumber: 'CK-1', transactionDate });
   const fixture = () => buildFakeDb({
      customers: [{ account_id: 1, customer_id: 2 }],
      customer_payments: [],
      customer_payments_processed: [{ account_id: 1, payment_id: 5, is_payment_processed: false, deleted: false, note: null }]
   });

   it('refuses a numeric date with HTTP 400, posts no payment and leaves the pending row unprocessed', async () => {
      for (const transactionDate of [20270115, 1798675200000, true, [today], { day: today }, `${today} 10:00`, '2027-02-30']) {
         const db = fixture();
         const res = await approve(db, form(transactionDate));
         assert.equal(res.statusCode, 400, JSON.stringify(transactionDate));
         assert.match(res.body.message, /valid payment date/i);
         assert.equal(db._store.customer_payments.length, 0);
         assert.equal(db._store.customer_payments_processed[0].is_payment_processed, false);
      }
   });
   it('refuses a missing date the same way', async () => {
      const db = fixture();
      assert.equal((await approve(db, form(undefined))).statusCode, 400);
      assert.equal(db._store.customer_payments.length, 0);
   });
});

describe('createPaymentCore (the path approval shares)', () => {
   const input = payment_date => ({ paymentFields: { account_id: 1, customer_id: 2, customer_invoice_id: 5, payment_amount: 500, payment_date, payment_reference_number: 'CK-1' } });
   const rejected = async payment_date => {
      const db = buildFakeDb({ customers: [{ account_id: 1, customer_id: 2 }], customer_payments: [] });
      const trx = Object.assign(table => db(table), db, { isTransaction: true });
      const error = await createPaymentCore(trx, input(payment_date)).then(() => null, e => e);
      assert.equal(db._store.customer_payments.length, 0);
      return error;
   };
   it('refuses a later day and a number as the payment date with 400 before touching the ledger', async () => {
      assert.equal((await rejected(tomorrow)).statusCode, 400);
      assert.match((await rejected(tomorrow)).message, /future/i);
      assert.equal((await rejected(20270115)).statusCode, 400);
      assert.match((await rejected(20270115)).message, /valid payment date/i);
      assert.equal((await rejected(dayjs(tomorrow).toDate())).statusCode, 400);
   });
});

describe('updating a payment (updatePaymentCore)', () => {
   const payment = { account_id: 1, customer_id: 2, payment_id: 3, payment_amount: '-500.00', customer_invoice_id: 5, customer_job_id: 6, payment_date: '2026-11-01', note: null };
   function fixture(row = payment) {
      const db = buildFakeDb({
         customers: [{ account_id: 1, customer_id: 2 }],
         customer_payments: [{ ...row }],
         customer_retainers_and_prepayments: [],
         customer_invoices: [{ account_id: 1, customer_id: 2, customer_invoice_id: 5, parent_invoice_id: 1 }]
      });
      return Object.assign(table => db(table), db, { isTransaction: true });
   }
   const update = (db, fields) => updatePaymentCore(db, { accountId: 1, paymentFields: restoreDataTypesPaymentsTableOnUpdate({ paymentID: 3, unitCost: 500, ...fields }) });
   async function invoke(db, body) {
      const route = router.stack.find(layer => layer.route?.path === '/updatePayment/:accountID/:userID').route;
      const res = { status(code) { this.statusCode = code; return this; }, send(value) { this.body = value; } };
      await route.stack[route.stack.length - 1].handle({ app: { get: () => db }, params: { accountID: '1' }, user: { access_level: 'Manager' }, body: { payment: body } }, res);
      return res;
   }

   it('refuses a changed date after today with HTTP 400 and leaves the payment alone', async () => {
      const db = fixture();
      const res = await invoke(db, { paymentID: 3, unitCost: 500, transactionDate: tomorrow });
      assert.equal(res.statusCode, 400);
      assert.equal(res.body.status, 400);
      assert.match(res.body.message, /future/i);
      assert.equal(db._store.customer_payments[0].payment_date, '2026-11-01');
   });
   it('moves the date to today but not beyond', async () => {
      const db = fixture();
      await update(db, { transactionDate: today });
      assert.equal(db._store.customer_payments[0].payment_date, today);
      await assert.rejects(update(db, { transactionDate: tomorrow }), { statusCode: 400, message: /future/i });
      assert.equal(db._store.customer_payments[0].payment_date, today);
   });
   it('does not block other edits of a payment already stored with a later date', async () => {
      const db = fixture({ ...payment, payment_date: tomorrow });
      await update(db, { transactionDate: tomorrow, note: 'corrected note' });
      assert.equal(db._store.customer_payments[0].note, 'corrected note');
   });
   it('refuses a reference longer than the column', async () => {
      const db = fixture();
      await assert.rejects(update(db, { paymentReferenceNumber: 'B'.repeat(PAYMENT_REFERENCE_MAX + 1) }), { statusCode: 400, message: /at most 50 characters/ });
      assert.equal(db._store.customer_payments[0].payment_reference_number, undefined);
   });
});
