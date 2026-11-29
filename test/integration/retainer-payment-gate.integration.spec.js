/**
 * Future-dated retainer-funded work: the auto 'Retainer' payment bills with its entry
 * (statement-building review, item 2). Runs the engine's REAL payment query
 * (invoice-service.getPaymentsByCustomerID) against the sandbox account 9001:
 *
 *   - an entry dated after the billing day holds its auto payment back, whether
 *     the payment was created before or after the newest statement;
 *   - once the billing day reaches the entry date, the unstamped payment is
 *     selected even though it predates the newest statement;
 *   - an ordinary payment keeps the created_at statement gate;
 *   - the unit-tested SQL (test/endpoints/invoice/retainer-payment-gate.spec.js)
 *     actually executes in Postgres, including the work-through and allow-list forms.
 *
 * Fixtures follow transactions-ledger-seams.integration.spec.js; everything is
 * removed in `after`. Run:
 *   DS2_ENV_FILE=.env.local node_modules/.bin/mocha --require test/setup.js \
 *     test/integration/retainer-payment-gate.integration.spec.js --exit --timeout 120000
 */
const dayjs = require('dayjs');
const { bootHttp, uniqueName, expectEnvelopeOk } = require('./_http');
const { retainerDrawMarker } = require('../../src/endpoints/transactions/sharedTransactionFunctions');
const invoiceService = require('../../src/endpoints/invoice/invoice-service');

describe('integration: auto retainer payment follows its future-dated entry onto the same statement', function () {
   this.timeout(120_000);

   const A = 9001;
   const U = 90013;
   const GWD_ID = 90031;
   const JOB_TYPE_ID = 900201;
   const RUN_TAG = uniqueName('RPGATE').slice(0, 60);
   const today = dayjs().format('YYYY-MM-DD');
   const future = dayjs().add(20, 'day').format('YYYY-MM-DD');
   const base = `${A}/${U}`;

   let h;
   let db;
   const createdCustomers = [];

   const makeCustomer = async label => {
      const name = uniqueName(`RPGATE ${label}`);
      const [c] = await db('customers')
         .insert({ account_id: A, customer_name: name, display_name: name, is_commercial_customer: false, is_customer_active: true, is_billable: true, is_recurring: false })
         .returning('customer_id');
      const customerId = c.customer_id || c;
      createdCustomers.push(customerId);
      const [info] = await db('customer_information')
         .insert({ account_id: A, customer_id: customerId, customer_street: '1 Gate Way', customer_city: 'Mesa', customer_state: 'AZ', customer_zip: '85201',
            is_this_address_active: true, is_customer_physical_address: true, is_customer_billing_address: true, is_customer_mailing_address: true, created_by_user_id: U })
         .returning('customer_info_id');
      return { customerId, infoId: info.customer_info_id || info, label };
   };
   const makeJob = async cust => {
      const [row] = await db('customer_jobs')
         .insert({ account_id: A, customer_id: cust.customerId, job_type_id: JOB_TYPE_ID, current_job_total: 0, is_quote: false, is_job_complete: false, created_by_user_id: U })
         .returning('customer_job_id');
      return row.customer_job_id || row;
   };
   const makeRetainer = async (cust, amount) => {
      const [row] = await db('customer_retainers_and_prepayments')
         .insert({ parent_retainer_id: null, customer_id: cust.customerId, account_id: A, display_name: `Retainer ${cust.label}`, type_of_hold: 'Retainer',
            starting_amount: -amount, current_amount: -amount, form_of_payment: 'Check', payment_reference_number: 'R-1', is_retainer_active: true, created_by_user_id: U })
         .returning('*');
      return row;
   };
   const makeParent = async (cust, total) => {
      const [row] = await db('customer_invoices')
         .insert({ account_id: A, customer_id: cust.customerId, customer_info_id: cust.infoId, invoice_number: `A-RPG-${cust.customerId}-${Date.now().toString(36)}`,
            invoice_date: today, due_date: today, beginning_balance: 0, total_payments: 0, total_charges: total, total_write_offs: 0, total_retainers: 0,
            total_amount_due: total, remaining_balance_on_invoice: total, is_invoice_paid_in_full: false, created_by_user_id: U })
         .returning('*');
      return row;
   };
   const newForm = (cust, jobId, extra = {}) => ({
      customerID: cust.customerId, customerJobID: jobId, selectedRetainerID: null, loggedForUserID: U, selectedGeneralWorkDescriptionID: GWD_ID,
      detailedJobDescription: RUN_TAG, transactionDate: today, transactionType: 'Time', quantity: 1, unitCost: 50, totalTransaction: 50,
      isTransactionBillable: true, isInAdditionToMonthlyCharge: false, loggedByUserID: U, note: '', category: RUN_TAG, ...extra
   });
   const createEntry = async (cust, jobId, extra) => {
      expectEnvelopeOk(await h.as('admin').post(`/transactions/createTransaction/${base}`).send({ transaction: newForm(cust, jobId, extra) }), 'createTransaction');
      return db('customer_transactions').where({ account_id: A, customer_id: cust.customerId }).orderBy('transaction_id', 'desc').first();
   };
   const paymentForDraw = drawId => db('customer_payments').where({ account_id: A }).andWhere('note', 'like', `%${retainerDrawMarker(drawId)}%`).first();
   const statementPayments = async (cust, options) => {
      const markers = await invoiceService.getLastInvoiceMarkersByCustomerID(db, A, [cust.customerId]);
      const rows = (await invoiceService.getPaymentsByCustomerID(db, A, [cust.customerId], markers, options))[cust.customerId] || [];
      return rows.map(p => p.payment_id).sort((a, b) => a - b);
   };

   before(async function () {
      h = await bootHttp.call(this);
      db = h.db;
   });

   after(async () => {
      if (db) {
         await db('ai_category_training_examples').where({ account_id: A, original_category: RUN_TAG }).del();
         for (const id of createdCustomers) {
            const where = { account_id: A, customer_id: id };
            await db('customer_payments').where(where).del();
            await db('customer_transactions').where(where).del();
            await db('customer_retainers_and_prepayments').where(where).del();
            await db('customer_invoices').where(where).whereNotNull('parent_invoice_id').del();
            await db('customer_invoices').where(where).del();
            await db('customer_jobs').where(where).del();
            await db('customer_information').where(where).del();
            await db('customers').where(where).del();
         }
      }
      if (h) await h.close();
   });

   it('holds the payment of a future-dated entry back, then bills it with the entry although it predates the statement', async () => {
      const cust = await makeCustomer('future');
      const job = await makeJob(cust);
      const root = await makeRetainer(cust, 500);
      const entry = await createEntry(cust, job, { selectedRetainerID: root.retainer_id, transactionDate: future });
      const payment = await paymentForDraw(entry.retainer_id);
      expect(payment, 'auto retainer payment').to.exist;

      // Never billed: everything but the held-back payment.
      expect(await statementPayments(cust, { billingDate: today })).to.deep.equal([]);
      // A statement is issued after the payment was entered.
      await makeParent(cust, 0);
      expect(await statementPayments(cust, { billingDate: today })).to.deep.equal([]);
      // The billing day reaches the entry date: the payment bills with it.
      expect(await statementPayments(cust, { billingDate: future })).to.deep.equal([payment.payment_id]);
      // A work-through date before the entry still holds both back; a frozen allow-list without the entry too.
      expect(await statementPayments(cust, { billingDate: future, workThroughDate: today })).to.deep.equal([]);
      expect(await statementPayments(cust, { billingDate: future, allowList: { transactionIds: [-1], occurrenceIds: [] } })).to.deep.equal([]);
      expect(await statementPayments(cust, { billingDate: future, allowList: { transactionIds: [entry.transaction_id], occurrenceIds: [] } })).to.deep.equal([payment.payment_id]);
   });

   it('a funded entry dated today and an ordinary payment keep the created_at statement gate', async () => {
      const cust = await makeCustomer('today');
      const job = await makeJob(cust);
      const root = await makeRetainer(cust, 500);
      const before = await createEntry(cust, job, { selectedRetainerID: root.retainer_id });
      const beforePayment = await paymentForDraw(before.retainer_id);
      expect(await statementPayments(cust, { billingDate: today })).to.deep.equal([beforePayment.payment_id]);
      // Billed by a statement (stamped like finalize does).
      const parent = await makeParent(cust, 0);
      await db('customer_transactions').where({ account_id: A, transaction_id: before.transaction_id }).update({ customer_invoice_id: parent.customer_invoice_id });
      await db('customer_payments').where({ account_id: A, payment_id: beforePayment.payment_id }).update({ customer_invoice_id: parent.customer_invoice_id });
      expect(await statementPayments(cust, { billingDate: today })).to.deep.equal([]);

      const after = await createEntry(cust, job, { selectedRetainerID: root.retainer_id });
      const afterPayment = await paymentForDraw(after.retainer_id);
      expect(await statementPayments(cust, { billingDate: today })).to.deep.equal([afterPayment.payment_id]);
   });
});
