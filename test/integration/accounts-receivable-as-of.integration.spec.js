const { requireDb, closeDb, TEST_ACCOUNT_ID, TEST_ADMIN_USER_ID } = require('./_setup');
const fixture = require('./_review-fixture');
const ar = require('../../src/endpoints/accountsReceivable/accounts-receivable-service');
const { day } = require('../../src/endpoints/payments/receipt-values');

describe('AR aging report cutoffs', function () {
   let db, f, customer;
   const recordedThrough = '2026-11-01T15:00:00.000001Z';
   const late = '2026-11-01T15:00:00.000002Z';

   before(async function () {
      db = await requireDb.call(this);
      f = fixture({ db });
      customer = await f.customer();
      const job = await f.job(customer);
      const base = { customer_id: customer.customer_id, created_by_user_id: TEST_ADMIN_USER_ID };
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
      try { if (f) await f.cleanup(); } finally { await closeDb(); }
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
});
