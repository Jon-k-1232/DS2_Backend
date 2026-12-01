'use strict';
const { A2Scenario, ACCOUNT, ago, expect } = require('./_a2-fixture');
const { threeViews, insertParent } = require('./_a2-views');

// a2b-D7 has two claims, one test each (a different client per test). Both rest on the engine keeping ONE row per
// invoice_number (outstandingInvoicesCalculations.js:52-55) while the audit and AR sum every same-day chain
// (docs: owner decision "same-day chains summed"). invoice_number has no unique constraint (schema-snapshot-2026-09-22.sql:447).
//  1. Two live same-day parents with an equal invoice_number: one of them is dropped by the dedupe.
//  2. The branch at invoice-service.js:526-536 (paymentAfterLastBillDate) is NOT dead. A parent with a $0 remaining and no
//     children reaches it; isCurrentInvoice (:530) is true for a parent created on or after its own statement date, so the
//     $0 parent is emitted into filterInvoices. There the dedupe runs FIRST (:52-55, newest created_at wins because the
//     service orders created_at DESC) and the zero filter runs AFTER it (:58). A newer $0 parent therefore replaces an
//     older live parent that shares its invoice_number and date, and the $0 is then filtered: the live $200 vanishes.
//     With distinct numbers the branch is harmless (the $0 row is filtered on its own).
// Each test asserts the ENGINE figure first; Audit and AR (which do not dedupe by number) follow. Account 9001 only.
describe('A2 a2b-D7 same-day parents with an equal invoice number', function () {
   this.timeout(180000);
   let s, e;
   before(async () => {
      s = await new A2Scenario().boot();
      e = s.entityId;
   });
   after(async () => { if (s) await s.close(); });

   it('a2b-D7 two same-day parents ($200 + $300, same invoice number) are one $500 billed balance in Engine, Audit and AR', async () => {
      const c = await s.customer('A2 D7 duplicate number');
      const day = ago(10);
      const first = await insertParent(s, c, e, { number: 'A2-D7-DUP', date: day, remaining: 200 });
      const second = await insertParent(s, c, e, { number: 'A2-D7-DUP', date: day, remaining: 300 });
      expect(first.invoice_number, 'precondition: equal numbers').to.equal(second.invoice_number);
      expect(second.customer_invoice_id, 'precondition: two distinct chains').to.be.above(first.customer_invoice_id);
      expect((await s.db('customer_invoices').where({ account_id: ACCOUNT, customer_id: c.id }).whereNull('parent_invoice_id')).map(r => Number(r.remaining_balance_on_invoice)).sort(),
         'precondition: two live parents, $200 and $300').to.deep.equal([200, 300]);

      const v = await threeViews(s, e, c);
      expect(v.engine.billed, `engine beginning balance (views: ${JSON.stringify(v)})`).to.equal(500);
      expect(v.audit.billed, 'audit sums every same-day chain').to.equal(500);
      expect(v.ar.error, `AR must not fail (views: ${JSON.stringify(v)})`).to.equal(undefined);
      expect(v.ar.total, 'AR total_outstanding').to.equal(500);
   });

   it('a2b-D7 a newer $0 parent does not hide an older live $200 parent that shares its date and invoice number', async () => {
      const c = await s.customer('A2 D7 zero parent');
      const day = ago(10);
      // Explicit, distinct created_at values (same statement date): the insert order alone could tie within one millisecond,
      // and the service breaks ties by invoice id (invoice-service.js:479). Both are after the statement day, as a real parent is.
      const older = await insertParent(s, c, e, { number: 'A2-D7-ZERO', date: day, remaining: 200, createdAt: `${day} 12:00:00` });
      const newer = await insertParent(s, c, e, { number: 'A2-D7-ZERO', date: day, remaining: 0, paid: true, createdAt: `${day} 12:00:05` });
      expect(newer.invoice_number, 'precondition: equal numbers').to.equal(older.invoice_number);
      expect(String(newer.invoice_date), 'precondition: same statement date').to.equal(String(older.invoice_date));
      expect(new Date(newer.created_at).getTime(), 'precondition: the $0 parent is the newer row').to.be.above(new Date(older.created_at).getTime());
      expect((await s.db('customer_invoices').where({ account_id: ACCOUNT, customer_id: c.id }).whereNull('parent_invoice_id')).map(r => Number(r.remaining_balance_on_invoice)).sort((a, b) => a - b),
         'precondition: one live $200 parent and one $0 parent, no children').to.deep.equal([0, 200]);
      expect(await s.db('customer_invoices').where({ account_id: ACCOUNT, customer_id: c.id }).whereNotNull('parent_invoice_id'), 'precondition: no child snapshots').to.have.lengthOf(0);

      const v = await threeViews(s, e, c);
      expect(v.engine.billed, `engine beginning balance (views: ${JSON.stringify(v)})`).to.equal(200);
      expect(v.audit.billed, 'audit sums every same-day chain').to.equal(200);
      expect(v.ar.error, `AR must not fail (views: ${JSON.stringify(v)})`).to.equal(undefined);
      expect(v.ar.total, 'AR total_outstanding').to.equal(200);
   });
});
