const { requireDb, closeDb, TEST_ACCOUNT_ID, TEST_ADMIN_USER_ID } = require('./_setup');
const fixture = require('./_review-fixture');
const ar = require('../../src/endpoints/accountsReceivable/accounts-receivable-service');
const reference = require('../helpers/h10-original')('src/endpoints/accountsReceivable/accounts-receivable-service.js');
const context = require('../../src/endpoints/billingEntities/entity-context');
const values = require('../../src/endpoints/payments/receipt-values');
const { day } = values;

describe('AR aging report cutoffs', function () {
   let db, f, customer, secondBusiness;
   const recordedThrough = '2026-11-01T15:00:00.000001Z';
   const late = '2026-11-01T15:00:00.000002Z';

   before(async function () {
      db = await requireDb.call(this);
      f = fixture({ db });
      customer = await f.customer();
      const { billing_entity_id } = await db('billing_entities').where({ account_id: TEST_ACCOUNT_ID, is_default: true }).first();
      const job = await f.job(customer, { billing_entity_id });
      const base = { customer_id: customer.customer_id, created_by_user_id: TEST_ADMIN_USER_ID, billing_entity_id };
      const invoice = {
         ...base, customer_info_id: customer.customer_info_id, due_date: '2026-11-30',
         beginning_balance: 0, total_payments: 0, total_charges: 100, total_write_offs: 0,
         total_retainers: 0, total_amount_due: 100, remaining_balance_on_invoice: 100, is_invoice_paid_in_full: false
      };
      for (const date of ['2026-10-01', '2026-11-15']) {
         await f.insert('customer_invoices', { ...invoice, invoice_number: 'ASOF-' + customer.customer_id + '-' + date,
            invoice_date: date, created_at: date });
      }
      for (const [payment_date, payment_amount, created_at] of [
         ['2026-10-15', -5, recordedThrough], ['2026-11-01', -7, late], ['2026-11-27', -10, '2026-11-27']
      ]) {
         await f.insert('customer_payments', { ...base, payment_date, payment_amount, created_at });
      }
      for (const [transaction_date, created_at] of [['2026-11-01', late], ['2026-11-28', recordedThrough]]) {
         await f.insert('customer_transactions', { ...base, customer_job_id: job.customer_job_id, transaction_date,
            created_at, transaction_type: 'Time', logged_for_user_id: 90011, general_work_description_id: 90031,
            quantity: 1, unit_cost: 10, total_transaction: 10, is_excess_to_subscription: false, is_transaction_billable: true });
      }
   });

   after(async () => {
      try {
         if (f) await f.cleanup();
         if (secondBusiness) await db('billing_entities').where({
            account_id: TEST_ACCOUNT_ID, billing_entity_id: secondBusiness.billing_entity_id
         }).del();
      } finally { await closeDb(); }
   });

   const row = async options => (await ar.getAging(db, TEST_ACCOUNT_ID, {
      search: String(customer.customer_id), ...options
   })).rows[0];

   it('uses the last eligible payment, work and statement as of the reporting day', async () => {
      const r = await row({ asOf: '2026-11-01' });
      expect(day(r.last_payment_date)).to.equal('2026-11-01');
      expect(day(r.statement_date)).to.equal('2026-10-01');
      expect(r).to.include({ last_payment_amount: 7, has_work_since_last_payment: false,
         oldest_days: 31, oldest_open_charge_days: 31, bucket_31_60: 100 });
   });

   it('uses the inclusive saved-records cutoff for backdated payments and work', async () => {
      const r = await row({ asOf: '2026-11-01', recordedThrough });
      expect(day(r.last_payment_date)).to.equal('2026-10-15');
      expect(r).to.include({ last_payment_amount: 5, has_work_since_last_payment: false });
   });

   it('keeps current payment, work and age when no cutoff is supplied', async () => {
      const r = await row({});
      expect(day(r.last_payment_date)).to.equal('2026-11-27');
      expect(day(r.statement_date)).to.equal('2026-11-15');
      expect(r).to.include({ last_payment_amount: 10, has_work_since_last_payment: true,
         oldest_open_charge_days: (Date.parse(r.asOf) - Date.parse('2026-11-15')) / 86400000 });
   });

   it('matches the sequential bytes across businesses for implicit, today and historical cutoffs', async () => {
      const name = 'AR aging ' + customer.customer_id;
      secondBusiness = await f.insert('billing_entities', { name, legal_name: name, invoice_prefix: 'ARAGING' });
      const secondId = secondBusiness.billing_entity_id;
      await context.run(secondId, () => f.insert('customer_invoices', {
         billing_entity_id: secondId, customer_id: customer.customer_id, customer_info_id: customer.customer_info_id,
         created_by_user_id: TEST_ADMIN_USER_ID, invoice_number: 'AR-SECOND-' + customer.customer_id,
         invoice_date: '2026-10-20', created_at: '2026-10-20', due_date: '2026-11-30',
         beginning_balance: 0, total_payments: 0, total_charges: 42, total_write_offs: 0,
         total_retainers: 0, total_amount_due: 42, remaining_balance_on_invoice: 42, is_invoice_paid_in_full: false
      }));
      for (const options of [{}, { asOf: values.today() }, { asOf: '2026-11-01', recordedThrough }]) {
         const input = { search: String(customer.customer_id), ...options };
         await context.run(null, async () => {
            const actual = await ar.getAging(db, TEST_ACCOUNT_ID, input);
            const matches = actual.rows.filter(r => r.customer_id === customer.customer_id);
            expect(matches).to.have.length(2);
            expect(matches.find(r => r.billing_entity_id === secondId).total_outstanding).to.equal(42);
            // Replay the database clock without adding a cutoff option to the
            // request. The no-options case must exercise the current-statement SQL.
            const databaseCutoffs = values.databaseCutoffs;
            try {
               values.databaseCutoffs = (trx, opts) => databaseCutoffs(trx, { recordedThrough: actual.recordedThrough, ...opts });
               const expected = await reference.getAging(db, TEST_ACCOUNT_ID, input);
               expect(JSON.stringify(actual)).to.equal(JSON.stringify(expected));
            } finally { values.databaseCutoffs = databaseCutoffs; }
         });
      }
   });
});
