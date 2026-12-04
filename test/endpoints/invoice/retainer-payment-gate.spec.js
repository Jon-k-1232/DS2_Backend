/**
 * Future-dated retainer-funded work: the auto 'Retainer' payment bills with its entry.
 *
 * A billable entry funded from a retainer gets an auto 'Retainer' payment
 * (sharedTransactionFunctions.buildAutoRetainerPayment, note `[retainer_draw:D]`,
 * D = the entry's retainer_id). The entry is billed through the work-period date
 * gate (workPeriod.restrictWork); the payment used to be selected by the created_at
 * statement gate alone, so a charge dated after the billing day stayed unbilled
 * while its payment was credited on today's statement and locked there — and the
 * charge then billed in full later. Now the payment follows its still-unbilled
 * entry: held back with it, picked up with it (even though it was created before
 * that later statement), and not captured as a member of a statement that did not
 * bill it. Account Audit mirrors the same rule.
 *
 * No database: the engine's query builders are compiled with knex (pg dialect) and
 * captureIssue runs against a recording transaction.
 */
const { expect } = require('chai');
const pg = require('knex')({ client: 'pg' });
const invoiceService = require('../../../src/endpoints/invoice/invoice-service');
const { captureIssue } = require('../../../src/endpoints/invoice/sentInvoiceLocks');
const { auditCustomerLedger } = require('../../../src/endpoints/accountAudit/account-audit-logic');

const CID = 7;
const marker = { customer_id: CID, customer_invoice_id: 500, invoice_number: 'INV-500', invoice_date: '2026-11-30', created_at: new Date('2026-11-30T17:00:00Z') };

// Run a query builder for its SQL instead of executing it.
const recording = (rowsFor = () => []) => {
   const captured = [];
   const wrap = qb => {
      qb.then = (resolve, reject) => {
         const query = qb.toSQL();
         captured.push(query);
         return Promise.resolve(rowsFor(query)).then(resolve, reject);
      };
      return qb;
   };
   const db = (...args) => wrap(pg(...args));
   db.select = (...args) => wrap(pg.select(...args));
   db.raw = (...args) => pg.raw(...args);
   return { db, captured };
};
const paymentsSql = async (lookup, options, customerIDs = [CID]) => {
   const { db, captured } = recording();
   await invoiceService.getPaymentsByCustomerID(db, 1, customerIDs, lookup, options);
   return captured[0];
};
const linkedIDs = 'select "payment_id" from "linked_charges" as "linked_charge"';
const veto = `not exists (${linkedIDs} where "linked_charge"."payment_id" = "customer_payments"."payment_id" and not`;

describe('getPaymentsByCustomerID — the auto retainer payment follows its unbilled entry', () => {
   it('holds back a payment whose unbilled entry is dated after the billing day (same gate as the entry)', async () => {
      const { sql, bindings } = await paymentsSql({ [CID]: marker }, { billingDate: '2026-12-01' });
      expect(sql).to.include(`${veto} ("linked_charge"."transaction_date" <= ?))`);
      expect(bindings.slice(-2)).to.deep.equal(['2026-12-01', '2026-12-01']);
      expect(bindings).to.include(500);
   });

   it('picks up an unstamped payment of an entry now inside the period, even if created before the newest statement', async () => {
      const { sql } = await paymentsSql({ [CID]: marker }, { billingDate: '2026-12-31' });
      expect(sql).to.include(') or ("customer_payments"."customer_invoice_id" is null and "customer_payments"."payment_id" in ('
         + linkedIDs + ' where ("linked_charge"."transaction_date" <= ?)))');
   });

   it('uses the selected work-through date like the entry query (recurring fees still through the billing date)', async () => {
      const { sql, bindings } = await paymentsSql({ [CID]: marker }, { billingDate: '2026-12-31', workThroughDate: '2026-12-10' });
      expect(sql).to.include('"linked_charge"."transaction_date" <= ? and ("linked_charge"."transaction_date" <= ? or exists (select 1 from "recurring_charge_occurrences" as "o" where o.transaction_id = "linked_charge"."transaction_id"))');
      expect(bindings.slice(-4)).to.deep.equal(['2026-12-31', '2026-12-10', '2026-12-31', '2026-12-10']);
   });

   it('applies a frozen draft allow-list to the entry the payment belongs to', async () => {
      const { sql, bindings } = await paymentsSql({ [CID]: marker }, { billingDate: '2026-12-31', allowList: { transactionIds: [900], occurrenceIds: [] } });
      expect(sql).to.include('"linked_charge"."transaction_id" in (?)');
      expect(bindings).to.include(900);
   });

   it('a never-billed customer keeps every payment except one whose entry is outside the period', async () => {
      const { sql, bindings } = await paymentsSql({}, { billingDate: '2026-12-01' });
      expect(bindings).to.include('none');
      expect(sql).to.not.include('or ("customer_payments"."customer_invoice_id" is null');
      expect(sql).to.include(veto);
      expect(bindings.slice(-1)).to.deep.equal(['2026-12-01']);
   });

   it('builds one scoped set of linked charges and one rescue branch for a 310-customer batch', async () => {
      const ids = Array.from({ length: 310 }, (_, i) => i + 1);
      const lookup = Object.fromEntries(ids.map(id => [id, { ...marker, customer_invoice_id: 500 + id }]));
      const { sql } = await paymentsSql(lookup, { billingDate: '2026-12-31' }, ids);
      expect(sql).to.include('"draw_markers" as materialized (select');
      expect(sql.match(/regexp_matches\(/g)).to.have.length(1);
      expect(sql.match(/"customer_transactions" as "linked_charge"/g)).to.have.length(1);
      expect(sql.match(/"customer_payments"\."payment_id" in \(/g)).to.have.length(1);
      // The 310 per-client gates are one VALUES relation joined once, not 310 OR-branches.
      expect(sql.match(/\?::int, \?::text, \?::int, \?::timestamp/g)).to.have.length(310);
      expect(sql.match(/customer_invoices AS gate_invoice/g)).to.have.length(1);
      expect(sql).to.not.include('ci_marker');
      expect(sql).to.include('"linked_charge"."account_id" = "draw_payment"."account_id" and "linked_charge"."customer_id" = "draw_payment"."customer_id"');
      expect(sql).to.include('"draw_payment"."account_id" = ? and "draw_payment"."customer_id" in (');
      expect(sql).to.include('"linked_charge"."customer_invoice_id" is null and "linked_charge"."retainer_id" is not null');
   });

   it('matches the same literal IDs as the old position test, including every marker in free-form notes', async () => {
      const { sql, bindings: [pattern] } = await paymentsSql({}, { billingDate: '2026-12-31' });
      expect(sql).to.include("(regexp_matches(draw_payment.note, ?, 'g'))[1] AS draw_id");
      expect(sql).to.include('linked_charge.retainer_id::text = draw_payment.draw_id');
      const ids = [-2147483648, -4, 0, 4, 41, 2147483647];
      for (const note of [null, 'ordinary', '[retainer_draw:004] [retainer_draw:+4] [retainer_draw:-0]',
         '[retainer_draw:41][retainer_draw:4] again [retainer_draw:41]', '[retainer_draw:999999999999999999999]',
         '[retainer_draw:-4] [retainer_draw:0]', '[retainer_draw:-2147483648] [retainer_draw:2147483647]']) {
         const matches = Array.from((note || '').matchAll(new RegExp(pattern, 'g')), m => m[1]);
         expect(ids.filter(id => matches.includes(String(id))), note).to.deep.equal(
            ids.filter(id => (note || '').includes(`[retainer_draw:${id}]`)));
      }
   });

   it('createInvoiceQueries passes the billing period to the payment query', () => {
      const source = require('fs').readFileSync(require.resolve('../../../src/endpoints/invoice/createInvoice/createInvoiceQueries'), 'utf8');
      expect(source).to.include('getPaymentsByCustomerID(db, accountID, customerIDs, lastInvoiceMarkerByCustomerID, options)');
   });
});

describe('captureIssue — a held-back auto retainer payment is not locked onto the statement', () => {
   const parent = { account_id: 1, customer_id: CID, billing_entity_id: 3, customer_invoice_id: 500, invoice_number: 'INV-500', invoice_file_location: 'k', total_amount_due: 100 };
   const run = async () => {
      const { db, captured } = recording(q => (q.method === 'insert' ? [{ account_id: 1, invoice_id: 500, invoice_number: 'INV-500', artifact_key: 'k' }] : []));
      await captureIssue(db, parent, { includeCreditStatement: false }, 9);
      return captured.filter(q => q.method === 'select');
   };

   it('payments: issuance boundary, minus unstamped payments of still-unbilled entries', async () => {
      const payments = (await run()).find(q => /from "customer_payments"/.test(q.sql));
      expect(payments.sql).to.include('created_at <= (SELECT issued_at FROM invoice_issues WHERE account_id=? AND invoice_id=?)');
      expect(payments.sql).to.include('and not ("customer_payments"."customer_invoice_id" is null and "customer_payments"."payment_id" in (with "draw_markers" as materialized (');
      expect(payments.sql).to.include('select "draw_payment"."payment_id" from "draw_markers" as "draw_payment"');
      expect(payments.sql).to.include('linked_charge.retainer_id::text = draw_payment.draw_id');
      expect(payments.sql).not.to.include('transaction_date');
   });

   it('other ledger rows keep their existing membership rules', async () => {
      const selects = await run();
      const work = selects.find(q => /from "customer_transactions"/.test(q.sql) && !/linked_charge/.test(q.sql));
      expect(work.sql).to.include('"customer_invoice_id" is not null');
      expect(work.sql).to.not.include('issued_at');
      for (const table of ['customer_writeoffs', 'customer_invoices', 'customer_retainers_and_prepayments']) {
         const q = selects.find(s => s.sql.includes(`from "${table}"`));
         expect(q.sql, table).to.include('created_at <= (SELECT issued_at');
         expect(q.sql, table).to.not.include('linked_charge');
      }
   });
});

describe('Account Audit mirrors the engine for a future-dated retainer-funded entry', () => {
   const customer = { customer_id: CID, display_name: 'Gate Test', is_customer_active: true };
   const statement = { customer_invoice_id: 500, parent_invoice_id: null, customer_id: CID, invoice_number: 'INV-500', invoice_date: '2026-11-30', due_date: '2026-12-30',
      beginning_balance: 0, total_amount_due: 100, remaining_balance_on_invoice: 100, is_invoice_paid_in_full: false, notes: null,
      created_at: new Date('2026-11-30T17:00:00Z'), created_at_exact: '2026-11-30 17:00:00' };
   const charge = { transaction_id: 900, customer_id: CID, customer_job_id: 10, retainer_id: 41, total_transaction: 200, is_transaction_billable: true,
      customer_invoice_id: null, transaction_date: '2026-12-15', transaction_day: '2026-12-15' };
   const at = ts => ({ created_at: new Date(ts.replace(' ', 'T') + 'Z'), created_at_exact: ts });
   const autoPayment = (ts, fields = {}) => ({ payment_id: 301, customer_id: CID, customer_job_id: 10, retainer_id: 40, payment_amount: -200, payment_date: '2026-12-15',
      customer_invoice_id: null, form_of_payment: 'Retainer', payment_reference_number: 'Retainer', note: '[retainer_draw:41]', ...at(ts), ...fields });
   const audit = (payments, transactions, period) => auditCustomerLedger({ customer, invoices: [statement], payments, writeoffs: [], transactions, ...period }).totals;

   it('before the entry date: neither the entry nor its payment is on the next bill (payment entered before the statement)', () => {
      const t = audit([autoPayment('2026-11-28 10:00:00')], [charge], { billingDate: '2026-12-01' });
      expect(t.unbilled_billable_on_jobs).to.equal(0);
      expect(t.unbilled_payments).to.equal(0);
      expect(t.audit_balance).to.equal(100);
   });

   it('before the entry date: a payment entered after the statement is also held back (was credited early)', () => {
      const t = audit([autoPayment('2026-12-01 09:00:00')], [charge], { billingDate: '2026-12-01' });
      expect(t.unbilled_payments).to.equal(0);
      expect(t.audit_balance).to.equal(100);
   });

   it('once the entry is in the period: both bill together, though the payment predates the newest statement', () => {
      const t = audit([autoPayment('2026-11-28 10:00:00')], [charge], { billingDate: '2026-12-31' });
      expect(t.unbilled_billable_on_jobs).to.equal(200);
      expect(t.unbilled_payments).to.equal(200);
      expect(t.audit_balance).to.equal(100);
   });

   it('a work-through date before the entry date holds both back', () => {
      const t = audit([autoPayment('2026-12-01 09:00:00')], [charge], { billingDate: '2026-12-31', workThroughDate: '2026-12-10' });
      expect(t.unbilled_billable_on_jobs).to.equal(0);
      expect(t.unbilled_payments).to.equal(0);
   });

   it('ordinary payments, and payments of already billed entries, keep the created_at statement gate', () => {
      const check = (id, ts) => ({ payment_id: id, customer_id: CID, payment_amount: -25, payment_date: '2026-11-29', customer_invoice_id: null, form_of_payment: 'Check', note: null, ...at(ts) });
      const billedCharge = { ...charge, customer_invoice_id: 500 };
      const t = audit([check(1, '2026-11-29 10:00:00'), check(2, '2026-12-01 10:00:00'), autoPayment('2026-12-01 11:00:00', { payment_id: 3 }), autoPayment('2026-11-28 11:00:00', { payment_id: 4 })],
         [billedCharge], { billingDate: '2026-12-01' });
      // check #2 and auto #3 (after the statement) only.
      expect(t.unbilled_payments).to.equal(225);
   });
});
