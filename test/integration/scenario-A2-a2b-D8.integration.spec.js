'use strict';
const { A2Scenario, ACCOUNT, ago, today, expect } = require('./_a2-fixture');
const ctx = require('../../src/endpoints/billingEntities/entity-context');
const { findCustomersNeedingInvoices } = require('../../src/endpoints/invoice/invoiceEligibility/invoiceEligibility');
const { auditCustomerLedger } = require('../../src/endpoints/accountAudit/account-audit-logic');
const auditSvc = require('../../src/endpoints/accountAudit/account-audit-service');
const { threeViews, insertParent } = require('./_a2-views');
const { fetchInitialQueryItems } = require('../../src/endpoints/invoice/createInvoice/createInvoiceQueries');

// a2b-D8 has three claims; two are checked by the single test below and the third is documented as not a defect. Each
// result is evaluated first and the two tested ones are asserted together at the end, so a failure of one cannot hide the other.
//  - Eligibility: the list counts every payment created after the newest statement (invoiceEligibility.js:129) without
//    the engine's work-period rule for retainer draws (invoice-service.js:385-386: a draw whose funded charge is outside
//    the selected period is held back). Its transactions ARE restricted to the period (invoiceEligibility.js:54,
//    restrictWork). A client whose only pending item is such a deferred draw is therefore listed although Engine and
//    Audit both price $0 for that cutoff. (The grid's later "hide zero balances" filter, invoiceEligibility.js:136-137
//    comment, is a display filter; no rule says a client with nothing to bill at the cutoff belongs in the eligible list.)
//  - Dates: node-postgres returns a DATE as local midnight (no type parser is installed, src/utils/db.js); the audit must
//    report the calendar day stored in any server time zone (account-audit-logic.js:17). A synthetic July 1 parent is inserted
//    and read back through the public account-audit-service getInvoices (the same read the audit route uses) with the process
//    zone set to Pacific/Auckland (UTC+12), then passed to auditCustomerLedger in that zone, so a fix in either the read or the
//    calculation corrects the result. TZ is restored in finally; nothing else runs while the zone is changed.
//  - Not tested (NOT-A-DEFECT): "eligibility compares work with today instead of the work-through date". Ordinary work is
//    already cut off in SQL at the work-through date (invoiceEligibility.js:54, workPeriod.js:24: transaction_date <=
//    workThroughDate), so the later `dateKey(transaction_date) <= today` at invoiceEligibility.js:118 drops nothing further
//    when `today` is the billing date (the work-through date never exceeds it, workPeriod.js:9). Recurring occurrences are deliberately allowed up to the BILLING date even when
//    the work-through date is earlier (workPeriod.js:20-22, `orWhereExists(occurrences())`), and `today` is that billing
//    date, so comparing with it at :118 is the intended bound for them. dateKey (dayjs local format of a local-midnight
//    Date) is zone-safe, unlike the audit's toISOString conversion tested below.
// Account 9001 only.
// The stored statement is read through account-audit-service (as the audit route does) and audited with the process zone
// east of UTC. Only the zone is varied; no other test code runs while it is changed.
async function auditDatesInAuckland(s, entityId, c) {
   const previousTz = process.env.TZ;
   process.env.TZ = 'Pacific/Auckland';
   try {
      const offset = new Date(2026, 6, 1).getTimezoneOffset();
      return await ctx.run(entityId, async () => {
         const customer = await auditSvc.getCustomer(s.db, ACCOUNT, c.id);
         const invoices = await auditSvc.getInvoices(s.db, ACCOUNT, c.id);
         const audit = auditCustomerLedger({ customer, invoices, payments: [], writeoffs: [], transactions: [], retainers: [], retainerEvents: [], billingDate: '2026-12-01', workThroughDate: '2026-12-01' });
         return { offset, invoiceDate: audit.invoice_breakdown[0].invoice_date, lastBillDate: audit.totals.last_bill_date };
      });
   } finally {
      if (previousTz === undefined) delete process.env.TZ; else process.env.TZ = previousTz;
   }
}

describe('A2 a2b-D8 eligibility and audit dates', function () {
   this.timeout(180000);
   let s, e, c;
   before(async () => {
      s = await new A2Scenario().boot();
      e = s.entityId;
      c = await s.customer('A2 D8 deferred draw');
   });
   after(async () => { if (s) await s.close(); });

   it('a2b-D8 a client whose only pending item is a deferred retainer draw is not eligible for that cutoff, and audit dates are the stored calendar day in UTC+12', async () => {
      // Audit dates: a synthetic July 1 parent for a separate client, stored as the calendar day 2026-07-01.
      const dated = await s.customer('A2 D8 audit dates');
      const july = await insertParent(s, dated, e, { number: 'A2-D8-JULY', date: '2026-07-01', remaining: 100, createdAt: '2026-07-01 12:00:00' });
      const storedDay = (await s.db.raw('SELECT invoice_date::text AS day FROM customer_invoices WHERE account_id = ? AND customer_invoice_id = ?', [ACCOUNT, july.customer_invoice_id])).rows[0];
      expect(storedDay.day, 'precondition: the parent is stored as the calendar day 2026-07-01').to.equal('2026-07-01');
      const dates = await auditDatesInAuckland(s, e, dated);
      expect(dates.offset, 'precondition: the date check ran east of UTC').to.be.below(0);

      const job = await s.job(c);
      const root = await s.retainer(c, 50);
      const work = await s.work(c, job, 25, { transactionDate: ago(10), selectedRetainerID: root.retainer_id });
      const stored = (await s.db.raw('SELECT transaction_id, customer_invoice_id, retainer_id, transaction_date::text AS day FROM customer_transactions WHERE account_id = ? AND transaction_id = ?', [ACCOUNT, work.transaction_id])).rows[0];
      expect(stored.day, 'precondition: the funded work is dated 10 days ago').to.equal(ago(10));
      expect(stored.customer_invoice_id, 'precondition: unbilled').to.equal(null);
      const draws = await s.db('customer_payments').where({ account_id: ACCOUNT, customer_id: c.id });
      expect(draws, 'precondition: the only payment is the auto retainer draw').to.have.lengthOf(1);
      expect(draws[0].note, 'precondition: the draw is linked to the funded work').to.contain(`[retainer_draw:${stored.retainer_id}]`);
      expect(await s.db('customer_invoices').where({ account_id: ACCOUNT, customer_id: c.id }), 'precondition: no statement yet').to.have.lengthOf(0);

      // Control: with the work inside the period the client is eligible (work, draw and balance all pending).
      const inPeriod = await ctx.run(e, () => findCustomersNeedingInvoices(s.db, ACCOUNT, today()));
      expect(inPeriod.some(r => r.customer_id === c.id), 'control: eligible when the funded work is inside the period').to.equal(true);

      // The priced inputs (what the engine loads and prices) at two cutoffs, by ID. A $0 net alone would not prove the
      // deferral: including the $25 charge and its -$25 draw also nets $0.
      const pricedInputs = async period => {
         const data = await ctx.run(e, () => fetchInitialQueryItems(s.db, { [c.id]: { customer_id: c.id } }, ACCOUNT, period));
         return {
            transactionIds: (data.customerTransactions[c.id] || []).map(t => Number(t.transaction_id)),
            paymentIds: (data.customerPayments[c.id] || []).map(p => Number(p.payment_id))
         };
      };
      const transactionId = Number(work.transaction_id), paymentId = Number(draws[0].payment_id);
      const inclusive = await pricedInputs({ billingDate: today(), workThroughDate: ago(10) });
      expect(inclusive.transactionIds, 'inclusive cutoff (work-through = the work date): the charge is a priced input').to.include(transactionId);
      expect(inclusive.paymentIds, 'inclusive cutoff: its retainer draw is a priced input').to.include(paymentId);

      // Cutoff 20 days ago: the work (and so its draw) is deferred. Engine and Audit both price $0 for this cutoff.
      const period = { billingDate: today(), workThroughDate: ago(20) };
      const earlier = await pricedInputs(period);
      expect(earlier.transactionIds, 'earlier cutoff: the charge is not a priced input').to.not.include(transactionId);
      expect(earlier.paymentIds, 'earlier cutoff: its retainer draw is not a priced input').to.not.include(paymentId);
      const v = await threeViews(s, e, c, period);
      expect([v.engine.next, v.audit.next], `precondition: nothing to bill at the cutoff, Engine / Audit (views: ${JSON.stringify(v)})`).to.deep.equal([0, 0]);

      const eligible = await ctx.run(e, () => findCustomersNeedingInvoices(s.db, ACCOUNT, today(), period));
      const row = eligible.find(r => r.customer_id === c.id);

      // Evaluate both claims, then assert them together.
      expect({ eligibleRow: row === undefined ? 'absent' : JSON.stringify(row), invoiceDate: dates.invoiceDate, lastBillDate: dates.lastBillDate },
         `eligibility at work-through ${period.workThroughDate}, audit invoice_breakdown[0].invoice_date and totals.last_bill_date`)
         .to.deep.equal({ eligibleRow: 'absent', invoiceDate: '2026-07-01', lastBillDate: '2026-07-01' });
   });
});
