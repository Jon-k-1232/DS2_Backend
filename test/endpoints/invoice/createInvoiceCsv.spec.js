const { expect } = require('chai');
const { createCsvData } = require('../../../src/endpoints/invoice/createInvoiceCsv/createInvoiceCsv');

const customer = (id, displayName, totals = {}) => ({
   customer_id: id,
   customerContactInformation: { display_name: displayName },
   outstandingInvoices: { outstandingInvoiceTotal: totals.outstanding ?? 0 },
   payments: { paymentTotal: totals.payments ?? 0 },
   transactions: { transactionsTotal: totals.transactions ?? 0 },
   writeOffs: { writeOffTotal: totals.writeOffs ?? 0 },
   retainers: { retainerTotal: totals.retainers ?? 0 },
   invoiceTotal: totals.invoiceTotal ?? 0,
   ...(totals.heldCreditApplied !== undefined && { heldCreditApplied: totals.heldCreditApplied })
});

describe('createInvoiceCsv (month-end CSV report)', () => {
   const lines = rows => createCsvData(rows).buffer.toString('utf8').split('\n');

   it('returns a csv buffer with the fixed header row and one line per customer', () => {
      const out = createCsvData([customer(1, 'Acme LLC', { invoiceTotal: 125.5 })]);
      expect(out.metadata).to.deep.equal({ type: 'csv', displayName: 'Monthly_CSV_Report' });
      const [header, row] = out.buffer.toString('utf8').split('\n');
      expect(header.split(',')[0]).to.equal('Customer ID');
      expect(header.split(',')).to.have.length(15);
      expect(row).to.equal('1,Acme LLC,0,0,0,0,0,125.5');
   });

   it('neutralises a customer name a spreadsheet would run as a formula', () => {
      const [, row] = lines([customer(7, '=HYPERLINK("http://evil.example","click")')]);
      expect(row.startsWith('7,')).to.equal(true);
      const nameCell = row.slice(2).split(',')[0];
      expect(nameCell.startsWith('"\'=') || nameCell.startsWith("'=")).to.equal(true, `name cell must not start with = : ${nameCell}`);
   });

   it('quotes a name containing commas instead of deleting them, and leaves numeric cells untouched', () => {
      const [, row] = lines([customer(9, 'Smith, Jones & Co', { payments: -225, invoiceTotal: 1042.75 })]);
      expect(row).to.equal('9,"Smith, Jones & Co",0,-225,0,0,0,1042.75');
   });

   // Invoice Total is net of receipt credit applied at finalize; Payment Total
   // carries it (as total_payments is stored), so the row adds up.
   it('includes applied receipt credit in Payment Total so the row adds up to Invoice Total', () => {
      const [, row] = lines([customer(3, 'Credit Co', { outstanding: 100, payments: -120.1, transactions: 400, writeOffs: -30, retainers: 75, heldCreditApplied: 50.2, invoiceTotal: 299.7 })]);
      const cells = row.split(',');
      expect(row).to.equal('3,Credit Co,100,-170.3,400,-30,75,299.7');
      const sum = [2, 3, 4, 5].reduce((n, i) => n + Number(cells[i]), 0);
      expect(Math.round(sum * 100) / 100).to.equal(Number(cells[7]));
   });

   it('leaves Payment Total unchanged when no receipt credit was applied', () => {
      const [, row] = lines([customer(4, 'Plain Co', { payments: -10, heldCreditApplied: 0, invoiceTotal: -10 })]);
      expect(row).to.equal('4,Plain Co,0,-10,0,0,0,-10');
   });
});
