/**
 * Statement totals block: the lines printed above the rule add up to Balance Due.
 *
 * Balance Due (invoiceTotal) is net of receipt credit applied at finalize
 * (calculateInvoices: invoiceTotal = preCreditInvoiceTotal - heldCreditApplied),
 * but the retainer summary printed only "Invoice Total Before Retainer" and the
 * retainer applied, which add up to the PRE-credit total. The applied receipt
 * credit is now its own line in that summary.
 *
 * A recording stand-in for the pdfkit document captures each text line and its
 * y position (no pdftotext needed).
 */
const { expect } = require('chai');
const { createTotalsSection } = require('../../src/pdfCreator/templateOne/templateFunctions/templateOneTotals');

const fakeDoc = () => {
   const lines = [];
   const rules = [];
   const doc = { page: { height: 1200, margins: { bottom: 50 } }, lines, rules };
   ['font', 'fontSize', 'lineCap', 'lineWidth', 'lineTo', 'stroke'].forEach(m => (doc[m] = () => doc));
   doc.moveTo = (x, y) => { rules.push(y); return doc; };
   doc.text = (text, x, y) => { lines.push({ text, y }); return doc; };
   return doc;
};
const settings = () => ({ normalFont: 'Helvetica', boldFont: 'Helvetica-Bold', lineHeight: 20, leftMargin: 40, rightMargin: 40, pageWidth: 800, endOfGroupingHeight: 100 });
const amountOf = (lines, label) => {
   const line = lines.find(l => l.text.startsWith(label));
   return line ? Number(line.text.slice(label.length).trim()) : undefined;
};
const render = details => {
   const doc = fakeDoc();
   const prefs = settings();
   createTotalsSection(doc, { retainers: { retainerRecords: [{ retainer_id: 1 }] }, remainingRetainer: 900, ...details }, prefs);
   return { lines: doc.lines, rules: doc.rules, end: prefs.endOfGroupingHeight };
};

describe('templateOne totals — receipt credit applied in the retainer summary', () => {
   const withCredit = { preRetainerInvoiceTotal: 600, retainerAppliedToInvoice: -100, heldCreditAvailable: 80, heldCreditApplied: 50, invoiceTotal: 450 };

   it('prints the applied receipt credit as its own signed line so the summary adds up to Balance Due', () => {
      const { lines } = render(withCredit);
      const before = amountOf(lines, 'Invoice Total Before Retainer/ Pre-Payment:');
      const retainer = amountOf(lines, 'Retainer/ Pre-Payment Applied to Invoice:');
      const credit = amountOf(lines, 'Receipt Credit Applied to Invoice:');
      const due = amountOf(lines, 'Balance Due:');
      expect(credit).to.equal(-50);
      expect(Math.round((before + retainer + credit) * 100) / 100).to.equal(due);
      expect(due).to.equal(450);
   });

   it('orders the line after the retainer applied and keeps the rule and Balance Due below every summary line', () => {
      const { lines, rules, end } = render(withCredit);
      const y = label => lines.find(l => l.text.startsWith(label)).y;
      expect(y('Receipt Credit Applied to Invoice:')).to.be.above(y('Retainer/ Pre-Payment Applied to Invoice:'));
      expect(y('Remaining Retainer/ Pre-Payment:')).to.be.above(y('Receipt Credit Applied to Invoice:'));
      expect(rules).to.have.length(1);
      expect(rules[0]).to.be.above(y('Remaining Retainer/ Pre-Payment:'));
      expect(y('Balance Due:')).to.be.above(rules[0]);
      expect(end).to.be.above(y('Balance Due:'));
      // The receipt credit block above the summary is unchanged.
      expect(lines.map(l => l.text)).to.include.members(['Receipt credit available: 80.00', 'Receipt credit applied this statement: 50.00', 'Receipt credit remaining: 30.00']);
   });

   it('without applied receipt credit the summary keeps its three-line layout', () => {
      const { lines, rules, end } = render({ preRetainerInvoiceTotal: 600, retainerAppliedToInvoice: -100, invoiceTotal: 500 });
      expect(lines.map(l => l.text)).to.deep.equal([
         'Invoice Total Before Retainer/ Pre-Payment: 600.00',
         'Retainer/ Pre-Payment Applied to Invoice: -100.00',
         'Remaining Retainer/ Pre-Payment: 900.00',
         'Balance Due: 500.00'
      ]);
      const top = 100 + 25;
      expect(lines.map(l => l.y)).to.deep.equal([top, top + 20, top + 40, top + 70]);
      expect(rules).to.deep.equal([top + 60]);
      expect(end).to.equal(top + 90);
   });

   it('credit available but none applied adds no summary line', () => {
      const { lines } = render({ preRetainerInvoiceTotal: 600, retainerAppliedToInvoice: -100, heldCreditAvailable: 80, heldCreditApplied: 0, invoiceTotal: 500 });
      expect(lines.some(l => l.text.startsWith('Receipt Credit Applied to Invoice:'))).to.equal(false);
   });

   it('no retainer summary: the receipt credit block and Balance Due print as before', () => {
      const doc = fakeDoc();
      createTotalsSection(doc, { retainers: { retainerRecords: [] }, retainerAppliedToInvoice: 0, remainingRetainer: 0, preRetainerInvoiceTotal: 450, heldCreditAvailable: 80, heldCreditApplied: 50, invoiceTotal: 450 }, settings());
      expect(doc.lines.map(l => l.text)).to.deep.equal(['Receipt credit available: 80.00', 'Receipt credit applied this statement: 50.00', 'Receipt credit remaining: 30.00', 'Balance Due: 450.00']);
      expect(doc.rules).to.deep.equal([]);
   });
});
