const assert = require('assert').strict;
const { buildFakeDb } = require('../transactions/_fakeDb');
const { updatePaymentCore, deletePaymentCore } = require('../../../src/endpoints/payments/payment-logic');
const { restoreDataTypesPaymentsTableOnUpdate } = require('../../../src/endpoints/payments/paymentsObjects');
const router = require('../../../src/endpoints/payments/payments-router');
const { isAdmin } = require('../../../src/endpoints/auth/jwt-auth');

const marker = '[prepayment_retainer:4]';
const payment = { account_id: 1, customer_id: 2, payment_id: 3, payment_amount: '-500.00',
   customer_invoice_id: 5, customer_job_id: 6, payment_date: '2026-11-01', note: marker };

function fixture(row = payment, retainers = [{ account_id: 1, customer_id: 2, retainer_id: 4, current_amount: -500 }]) {
   const db = buildFakeDb({
      customers: [{ account_id: 1, customer_id: 2 }],
      customer_payments: [{ ...row }],
      customer_retainers_and_prepayments: retainers,
      customer_invoices: [{ account_id: 1, customer_id: 2, customer_invoice_id: 5, parent_invoice_id: 1 }]
   });
   // The shared fake ignores raw predicates and treats <> as equality. There
   // is only one receipt with a prepayment link in each fixture.
   return Object.assign(table => {
      const query = db(table);
      if (table === 'customer_payments') query.andWhereRaw = sql => {
         assert.match(sql, /position\('\[prepayment_retainer:/);
         return { first: async () => undefined };
      };
      return query;
   }, db, { isTransaction: true });
}

const update = (db, fields) => updatePaymentCore(db, { accountId: 1,
   paymentFields: restoreDataTypesPaymentsTableOnUpdate({ paymentID: 3, unitCost: 500, ...fields }) });

async function invoke(name, db, body, role) {
   const route = router.stack.find(layer => layer.route?.path === '/' + name + '/:accountID/:userID').route;
   const handler = route.stack[route.stack.length - 1].handle;
   const res = { status(code) { this.statusCode = code; return this; }, send(value) { this.body = value; } };
   await handler({ app: { get: () => db }, params: { accountID: '1' }, user: { access_level: role }, body: { payment: body } }, res);
   return res;
}

describe('legacy payment mutations', () => {
   for (const fields of [{ unitCost: 100 }, { customerID: 9 }, { selectedInvoiceID: 8 },
      { selectedJobID: 8 }, { selectedJobID: null }, { transactionDate: '2026-11-02T00:15:00+14:00' }]) {
      it('rejects a live split edit ' + JSON.stringify(fields), async () => {
         const db = fixture();
         const res = await invoke('updatePayment', db, { paymentID: 3, unitCost: 500, ...fields }, 'Manager');
         assert.equal(res.statusCode, 409);
         assert.equal(res.body.status, 409);
         assert.match(res.body.message, /invoice payment and a prepayment retainer.*delete it and enter it again/i);
         assert.deepEqual(db._store.customer_payments, [payment]);
         assert.equal(db._store.customer_retainers_and_prepayments[0].current_amount, -500);
      });
   }

   it('allows metadata edits with a null invoice selection and preserves the link', async () => {
      const db = fixture();
      await update(db, { selectedInvoiceID: null, transactionDate: '2026-11-01', paymentReferenceNumber: '123',
         formOfPayment: 'Check', note: 'corrected' });
      const row = db._store.customer_payments[0];
      assert.deepEqual([row.customer_invoice_id, row.payment_reference_number, row.form_of_payment, row.note],
         [5, '123', 'Check', 'corrected ' + marker]);
   });

   it('ignores unusable core dates and reports an invalid amount before checking a split', async () => {
      const db = fixture();
      for (const transactionDate of [null, '', 'invalid']) await update(db, { transactionDate });
      assert.equal(db._store.customer_payments[0].payment_date, payment.payment_date);
      await assert.rejects(update(db, { unitCost: undefined }), { statusCode: 400 });
   });

   it('allows a date change when the linked retainer is gone', async () => {
      const db = fixture(payment, []);
      await update(db, { transactionDate: '2026-11-02' });
      assert.equal(db._store.customer_payments[0].payment_date, '2026-11-02');
   });

   for (const stored of [{ payment_amount: 500, note: null }, { payment_amount: -500, note: 'memo [reversal of payment #1]' }]) {
      it('authorizes deletion from stored data ' + JSON.stringify(stored), async () => {
         const row = { ...payment, ...stored };
         const db = fixture(row);
         const res = await invoke('deletePayment', db, { paymentID: 3, unitCost: -100, note: '', access_level: 'Admin' }, 'Manager');
         assert.equal(res.statusCode, 403);
         assert.deepEqual(res.body, { status: 403, message: 'Unauthorized' });
         assert.deepEqual(db._store.customer_payments, [row]);
      });
   }

   for (const role of ['Manager', 'Owner', 'Admin', 'Super Admin']) {
      it('checks ' + role + ' authority before restoring cancelled credit', async () => {
         const reversal = { ...payment, customer_invoice_id: null, payment_amount: 500, note: '[reversal of payment #9] NSF' };
         const credit = { account_id: 1, customer_id: 2, retainer_id: 4, starting_amount: -500,
            current_amount: 0, is_retainer_active: false, note: '[cancelled by reversal of payment #9]' };
         const db = fixture(reversal, [credit]);
         db._store.customer_payments.push({ ...payment, payment_id: 9, note: marker + ' [reversed 2026-11-02: NSF]' });
         const remove = deletePaymentCore(db, { accountId: 1, paymentId: 3, allowReversal: isAdmin({ access_level: role }) });
         if (role === 'Manager' || role === 'Owner') {
            await assert.rejects(remove, { statusCode: 403, message: 'Unauthorized' });
            assert.deepEqual(db._store.customer_retainers_and_prepayments, [credit]);
            assert.equal(db._store.customer_payments.length, 2);
         } else {
            await remove;
            assert.equal(db._store.customer_retainers_and_prepayments[0].current_amount, -500);
            assert.deepEqual(db._store.customer_payments.map(row => row.note), [marker]);
         }
      });
   }

   it('still deletes an ordinary unbilled payment without adjustment authority', async () => {
      const db = fixture({ ...payment, customer_invoice_id: null, note: null });
      await deletePaymentCore(db, { accountId: 1, paymentId: 3 });
      assert.equal(db._store.customer_payments.length, 0);
   });
});
