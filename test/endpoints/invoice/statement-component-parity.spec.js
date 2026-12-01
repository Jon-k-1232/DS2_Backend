const assert = require('node:assert/strict');
const { round2 } = require('../../../src/endpoints/payments/ledger-helpers');
const { calculateInvoices } = require('../../../src/endpoints/invoice/createInvoice/invoiceCalculations/calculateInvoices');
const { groupAndTotalWriteOffs } = require('../../../src/endpoints/invoice/createInvoice/invoiceCalculations/writeOffCalculations');
const { auditCustomerLedger } = require('../../../src/endpoints/accountAudit/account-audit-logic');

const { createCsvData } = require('../../../src/endpoints/invoice/createInvoiceCsv/createInvoiceCsv');

const customer = { customer_id: 7 };
const day = '2026-08-01';
const statement = (id, balance, parent = null) => ({
   customer_invoice_id: id, parent_invoice_id: parent, invoice_date: day,
   invoice_number: null, remaining_balance_on_invoice: balance, total_amount_due: balance
});
const work = (amount, date = day) => ({
   customer_job_id: 10, is_transaction_billable: true, total_transaction: amount, transaction_date: date
});
const calculate = (invoices, transactions, payments = []) => calculateInvoices([customer], {
   lastInvoiceDateByCustomerID: { 7: day + 'T00:00:00Z' }, customerOutstandingInvoices: { 7: invoices },
   customerTransactions: { 7: transactions }, customerPayments: { 7: payments }, customerWriteOffs: {}, customerRetainers: {}
})[0];
const audit = (invoices, transactions, payments = []) => auditCustomerLedger({
   customer, invoices, transactions, payments, writeoffs: [], billingDate: '2026-08-31', workThroughDate: day
});

describe('Statement components and audit parity', () => {
   it('rounds both signs of a half cent and reconciles the posted components', () => {
      for (const sign of [1, -1]) {
         assert.equal(round2(sign * 1.005), sign * 1.01);
         assert.equal(round2(sign * 10.075), sign * 10.08);
      }
      const result = calculate([statement(1, '1.004')], [work('1.004')]);
      assert.equal(result.outstandingInvoices.outstandingInvoiceTotal, 1);
      assert.equal(result.transactions.transactionsTotal, 1);
      assert.equal(result.invoiceTotal, 2);
   });

   it('keeps grouped payload and CSV component amounts in cents', () => {
      const amounts = ['0.10', '0.20'];
      const [invoice] = calculateInvoices([{ ...customer, showWriteOffs: true }], {
         lastInvoiceDateByCustomerID: { 7: day },
         customerOutstandingInvoices: { 7: amounts.map((amount, i) => statement(i + 1, amount)) },
         customerTransactions: { 7: amounts.map(amount => ({ ...work(amount), retainer_id: 42 })) },
         customerPayments: { 7: amounts.map(amount => ({ payment_amount: '-' + amount, retainer_id: 42 })) },
         customerWriteOffs: { 7: amounts.map(amount => ({ writeoff_amount: '-' + amount })) },
         customerRetainers: { 7: amounts.map((amount, i) => ({ retainer_id: i + 1, current_amount: '-' + amount })) }
      });
      assert.equal(invoice.transactions.transactionRecords[0].jobTotal, 0.3);
      assert.equal(invoice.payments.paymentsReceivedTotal, -0.3);
      assert.equal(invoice.writeOffs.writeOffsListedTotal, -0.3);
      assert.equal(invoice.transactionRetainerPayments.transactionRetainerPaymentTotal, -0.3);
      const { buffer } = createCsvData([{ ...invoice, customerContactInformation: { display_name: 'Fixture' } }]);
      assert.deepEqual(buffer.toString().split('\n')[1].split(',').slice(2, 8), ['0.3', '-0.3', '0.3', '-0.3', '-0.3', '0']);
   });

   it('uses the latest child of each independent root on a calendar day', () => {
      const root = statement(1, 400, 1);
      const latest = { ...statement(2, 200, 1), invoice_date: new Date(2026, 7, 1, 7) };
      const second = statement(3, 300);
      const result = calculate([latest, root, second], []);
      assert.equal(result.invoiceTotal, 500);
      assert.deepEqual(result.outstandingInvoices.outstandingInvoiceRecords, [latest, second]);
      const checked = audit([root, latest, second], []);
      assert.equal(checked.totals.outstanding_invoices, 500);
      assert.equal(checked.invoice_breakdown.find(row => row.root_id === 1).snapshot_count, 1);
   });

   it('uses the draw link or marker for the PDF subtotal and ignores a method-only label', () => {
      const payments = [
         { retainer_id: 3, form_of_payment: 'Check', payment_amount: '-0.10' },
         { note: '[retainer_draw:42]', form_of_payment: 'retainer', payment_amount: '-0.20' },
         { form_of_payment: 'Retainer', payment_amount: '-1.00' }
      ];
      const result = calculate([], [work('2.00')], payments);
      assert.equal(result.retainerAppliedToInvoice, -0.30);
      assert.equal(result.preRetainerInvoiceTotal, 1);
      assert.equal(result.invoiceTotal, 0.70);
   });

   it('preserves ineligible work in the audit ledger while excluding it from pricing', () => {
      const result = audit([], [{ ...work(100), billable_on_statement: false }]);
      assert.equal(result.totals.audit_balance, 0);
      assert.equal(result.totals.total_billable_transactions, 100);
      assert.equal(result.ledger.find(row => row.type === 'transaction_unbilled').charge, 100);
   });

   it('holds the whole draw when any linked work falls after the cutoff', () => {
      const due = { ...work(25), retainer_id: 42 };
      const later = { ...work(25, '2026-08-15'), retainer_id: 42 };
      const payment = { note: '[retainer_draw:42]', payment_amount: -50 };
      assert.equal(audit([], [due, later], [payment]).totals.audit_balance, 25);
      assert.equal(audit([], [later, due], [payment]).totals.audit_balance, 25);
      assert.equal(audit([], [due, { ...later, recurring_occurrence_id: 1 }], [payment]).totals.audit_balance, 0);
      const otherDraw = { ...later, retainer_id: 43 };
      assert.equal(audit([], [due, otherDraw], [{ ...payment, note: '[retainer_draw:42][retainer_draw:43]' }]).totals.audit_balance, 25);
   });

   it('uses the stored invoice day for audit dates and linked write-offs east of UTC', () => {
      const previous = process.env.TZ;
      try {
         process.env.TZ = 'Pacific/Auckland';
         const invoice = { ...statement(1, 100), invoice_date: new Date(2026, 7, 1) };
         const checked = audit([invoice], []);
         assert.equal(checked.invoice_breakdown[0].invoice_date, day);
         assert.equal(checked.totals.last_bill_date, day);
         const credit = date => ({ customer_invoice_id: 1, linked_chain_invoice_date: date, writeoff_amount: -10 });
         const writeOffs = groupAndTotalWriteOffs(7, {
            lastInvoiceDateByCustomerID: { 7: day },
            customerWriteOffs: { 7: [credit(invoice.invoice_date), credit(new Date(2026, 6, 31))] },
            customerTransactions: {}
         }, true);
         assert.equal(writeOffs.writeOffTotal, -10);
         assert.equal(writeOffs.writeOffsListedTotal, -20);
      } finally {
         if (previous === undefined) delete process.env.TZ;
         else process.env.TZ = previous;
      }
   });
});
