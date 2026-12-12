'use strict';

const { mock } = require('node:test');
const { Readable } = require('stream');
const { S3Client } = require('@aws-sdk/client-s3');
const { requireDb, closeDb, TEST_ACCOUNT_ID: accountID, TEST_ADMIN_USER_ID: userID } = require('./_setup');
const fixture = require('./_review-fixture');
const { fixtureMaintenance } = require('./_sent-fixture');
const { billingDateToday } = require('../../src/endpoints/invoice/billingDate');
const { restoreDataTypesTransactionsTableOnCreate } = require('../../src/endpoints/transactions/transactionsObjects');
const scope = require('../../src/endpoints/billingEntities/entity-context');
const invoiceService = require('../../src/endpoints/invoice/invoice-service');
const router = require('../../src/endpoints/invoice/invoice-router');

describe('skipped work on the next statement (fixture account 9001)', function () {
   this.timeout(120000);
   // Use the most recently completed January and issue on the real billing day.
   const billingDay = billingDateToday();
   const year = Number(billingDay.slice(0, 4)) - (billingDay.slice(5, 7) === '01' ? 1 : 0);
   const december = `${year - 1}-12-31`, january = `${year}-01-31`;
   let db, f, entity, storageStub;

   before(async function () {
      // _sent-fixture.unseal supports this loopback sandbox for cleaning up issued rows.
      if (accountID !== 9001 || process.env.DATABASE_NAME !== 'ds2_local' || !['localhost', '127.0.0.1'].includes(process.env.DB_DEV_HOST)
         || Number(process.env.DB_DEV_PORT) !== 5433) {
         throw new Error('Carry-forward requires ds2_local on loopback port 5433 for fixture-only cleanup.');
      }
      db = await requireDb.call(this);
      f = fixture({ db });
      entity = await db('billing_entities').where({ account_id: accountID, is_default: true }).first();
      // Exercise real rendering, stamping and issue capture, with no external artifact storage.
      storageStub = mock.method(S3Client.prototype, 'send', async command => {
         if (command.constructor.name === 'PutObjectCommand') return {};
         if (command.constructor.name === 'GetObjectCommand') return { Body: Readable.from([]) };
         throw new Error('Unexpected artifact operation: ' + command.constructor.name);
      });
   });

   after(async () => {
      if (storageStub) storageStub.mock.restore();
      try { if (f) await f.cleanup(); } finally { await closeDb(); }
   });

   // Invoke the registered handlers in process. Their snapshots, skip rules, transaction
   // locks and commits run against PostgreSQL under the selected fixture business.
   async function request(path, fields) {
      const route = router.stack.find(layer => layer.route?.path === path).route;
      const req = { app: { get: () => db }, params: { accountID, userID }, billingEntity: entity,
         user: { account_id: accountID, user_id: userID, access_level: 'admin' }, ...fields };
      const res = { set() { return this; }, status() { return this; }, send(body) { this.body = body; } };
      await scope.run(entity.billing_entity_id, () => route.stack[route.stack.length - 1].handle(req, res));
      expect(res.body.status, res.body.message).to.equal(200);
      return res.body;
   }
   function submit(customers, workThroughDate, settings = {}) {
      const invoicesToCreate = customers.map(({ customer_id, display_name }) => ({ customer_id, display_name, showWriteOffs: true }));
      return request('/createInvoice/:accountID/:userID', { body: { invoiceConfiguration: {
         invoicesToCreate, invoiceCreationSettings: { workThroughDate, ...settings }
      } } });
   }
   async function grid(customer, workThroughDate) {
      const body = await request('/createInvoice/AccountsWithBalance/:accountID/:invoiceID', { query: { workThroughDate } });
      const rows = body.outstandingBalanceList.activeOutstandingBalancesData.activeOutstandingBalances;
      const row = rows.find(r => r.customer_id === customer.customer_id && r.billing_entity_id === entity.billing_entity_id);
      expect(row, 'client appears on Create Invoice').to.exist;
      return row;
   }
   function work(customer, job, date, amount) {
      const row = restoreDataTypesTransactionsTableOnCreate(f.body(customer, job, {
         entityId: entity.billing_entity_id, transactionDate: date, unitCost: amount, totalTransaction: amount
      }));
      return f.insert('customer_transactions', { ...row, created_at: date + 'T12:00:00Z' });
   }
   const owned = (table, customer) => db(table).where({ account_id: accountID, customer_id: customer.customer_id });
   const parentIds = customer => owned('customer_invoices', customer).whereNull('parent_invoice_id')
      .orderBy('customer_invoice_id').pluck('customer_invoice_id');

   async function state(customer, transaction) {
      const marker = await invoiceService.getLastInvoiceMarkersByCustomerID(db, accountID, [customer.customer_id]);
      const row = await owned('customer_transactions', customer).where({ transaction_id: transaction.transaction_id }).first();
      const eligibility = await grid(customer, december);
      return { parents: await parentIds(customer), marker, linkedTo: row.customer_invoice_id, held: eligibility.held_credit_available,
         lastWorkThrough: eligibility.lastWorkThrough };
   }

   for (const scenario of ['owner omission', 'same-day rebill', 'credit balance']) {
      it(`carries December work after ${scenario} and issues only through January 31`, async () => {
         const x = await f.customer(), y = await f.customer();
         const business = { billing_entity_id: entity.billing_entity_id };
         const xJob = await f.job(x, business), yJob = await f.job(y, business);
         const old = await work(x, xJob, december, 100);
         const peer = await work(y, yJob, december, 40);
         if (scenario === 'owner omission') {
            // Reproduce a legacy link that the current write guard prevents creating.
            await fixtureMaintenance(db, accountID, async trx => {
               expect(await trx('customer_transactions').where({ account_id: accountID, customer_id: x.customer_id,
                  transaction_id: old.transaction_id }).update({ customer_job_id: yJob.customer_job_id })).to.equal(1);
            });
         }
         let prior;
         if (scenario === 'same-day rebill') {
            // A settled legacy parent triggers the real same-day guard, including for
            // older work which was never stamped. It has no issued artifact to rewrite.
            prior = await f.insert('customer_invoices', {
               ...business, customer_id: x.customer_id, customer_info_id: x.customer_info_id, invoice_number: `CF-${x.customer_id}`,
               invoice_date: billingDay, due_date: billingDay, fully_paid_date: billingDay, end_date: december,
               beginning_balance: 0, total_payments: 0, total_charges: 0, total_write_offs: 0, total_retainers: 0,
               total_amount_due: 0, remaining_balance_on_invoice: 0, is_invoice_paid_in_full: true, created_by_user_id: userID
            });
         }
         if (scenario === 'credit balance') {
            await f.insert('customer_payments', { ...business, customer_id: x.customer_id, payment_amount: -125,
               payment_date: december, form_of_payment: 'Check', is_transaction_billable: true, created_by_user_id: userID });
            // The deferred conservation check must see the whole receipt held at commit.
            await db.transaction(async trx => {
               const base = { account_id: accountID, customer_id: x.customer_id, billing_entity_id: entity.billing_entity_id };
               const [receipt] = await trx('payment_receipts').insert({ ...base, amount: 10, receipt_date: december,
                  method: 'cash', reason: 'Carry-forward fixture', created_by: userID }).returning('receipt_id');
               await trx('client_credit_lots').insert({ ...base, kind: 'held_receipt', amount: 10, effective_date: december,
                  receipt_id: receipt.receipt_id, origin_receipt_id: receipt.receipt_id, source_key: `receipt/${receipt.receipt_id}/excess` });
            });
         }
         const initial = await grid(x, december);
         expect(initial.billable_transactions_total).to.equal(100);
         expect(initial.invoice_total).to.equal(scenario === 'credit balance' ? -25 : 100);
         if (scenario === 'credit balance') expect(initial.held_credit_applied).to.equal(0);
         const before = await state(x, old);
         expect(before.linkedTo).to.equal(null);
         expect(before.held).to.equal(scenario === 'credit balance' ? 10 : 0);
         const result = await submit(scenario === 'owner omission' ? [y] : [y, x], december, { isFinalized: true });
         expect(result.committedInvoices.map(i => i.customer_id)).to.deep.equal([y.customer_id]);
         expect(await owned('customer_transactions', y).where({ transaction_id: peer.transaction_id }).pluck('customer_invoice_id'))
            .to.deep.equal([result.committedInvoices[0].customer_invoice_id]);
         if (scenario === 'owner omission') expect(result.skippedCustomers).to.deep.equal([]);
         else {
            expect(result.skippedCustomers).to.have.length(1);
            expect(result.skippedCustomers[0].customer_id).to.equal(x.customer_id);
            if (scenario === 'same-day rebill') expect(result.skippedCustomers[0].reason).to.include('Already finalized today');
            else expect(result.skippedCustomers[0].code).to.equal('CREDIT_NOT_SELECTED');
         }
         expect(await state(x, old)).to.deep.equal(before);

         if (scenario === 'owner omission') {
            for (const mode of [{ isRoughDraft: true }, { isCsvOnly: true }]) {
               const draft = await submit([x], december, mode);
               expect(draft.fileLocation).to.be.a('string').and.not.equal('');
               expect(draft.invoicesWithDetail[0].invoiceTotal).to.equal(100);
               expect(await state(x, old)).to.deep.equal(before);
            }
         }

         if (prior) {
            // Move just the synthetic guard fixture to its prior billing cycle,
            // after checking that the skipped finalize left its marker untouched.
            const priorDay = `${year}-01-05`;
            await fixtureMaintenance(db, accountID, async trx => {
               expect(await trx('customer_invoices').where({ account_id: accountID, customer_id: x.customer_id,
                  customer_invoice_id: prior.customer_invoice_id }).update({
                  invoice_date: priorDay, due_date: priorDay, fully_paid_date: priorDay, created_at: priorDay + 'T12:00:00Z'
               })).to.equal(1);
            });
         }
         const next = await work(x, xJob, january, 200);
         const sentinel = await work(x, xJob, `${year}-02-01`, 19);
         const expectedDue = scenario === 'credit balance' ? 165 : 300;
         const expectedIds = [old.transaction_id, next.transaction_id];
         expect(await grid(x, january)).to.include({ billable_transactions_total: 300, transaction_count: 2, invoice_total: expectedDue });
         const preview = (await submit([x], january)).invoicesWithDetail[0];
         expect(preview.transactions.transactionsTotal).to.equal(300);
         if (scenario === 'credit balance') {
            expect(preview.payments.paymentTotal).to.equal(-125);
            expect(preview.heldCreditApplied).to.equal(10);
         }
         expect(preview.invoiceTotal).to.equal(expectedDue);
         expect(preview.transactions.allTransactionRecords.map(t => t.transaction_id)).to.have.members(expectedIds);

         const final = await submit([x], january, { isFinalized: true });
         expect(final.committedInvoices).to.have.length(1);
         const [{ customer_invoice_id: parent, transactionsStamped }] = final.committedInvoices;
         expect(transactionsStamped).to.equal(2);
         expect(await parentIds(x)).to.deep.equal([...before.parents, parent]);
         const issued = await owned('customer_invoices', x).where({ customer_invoice_id: parent })
            .select('total_charges', 'total_amount_due', db.raw('invoice_date::text, end_date::text')).first();
         expect(issued).to.include({ invoice_date: billingDay, end_date: january });
         expect(Number(issued.total_charges)).to.equal(300);
         expect(Number(issued.total_amount_due)).to.equal(expectedDue);
         expect(await owned('customer_transactions', x).where({ customer_invoice_id: parent }).pluck('transaction_id'))
            .to.have.members(expectedIds);
         const memberships = await db('invoice_statement_members').where({ account_id: accountID, table_name: 'customer_transactions' })
            .whereIn('record_id', [...expectedIds, sentinel.transaction_id]).select('record_id', 'invoice_id');
         expect(memberships).to.have.deep.members(expectedIds.map(record_id => ({ record_id, invoice_id: parent })));
         expect(await owned('customer_transactions', x).whereNull('customer_invoice_id').pluck('transaction_id'))
            .to.deep.equal([sentinel.transaction_id]);
      });
   }
});
