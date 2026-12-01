'use strict';
const { A2Scenario, ACCOUNT, ago, expect } = require('./_a2-fixture');
const { fixtureMaintenance } = require('./_sent-fixture');
const { threeViews, insertParent } = require('./_a2-views');

// a2a-DEF-02: getLastInvoiceDatesByCustomerID treats a legacy self-referencing parent as a statement
// (invoice-service.js:232) but getOutstandingInvoices loads only parent_invoice_id IS NULL rows (:478), so the
// older parent is date-gated out and the self-referencing one is never loaded. Latent: production has no such row.
// The two tests below are separate claims on one fixture, so a failure of one is never read as a failure of the other:
//  - the DEF-02 verdict is the ENGINE's beginning balance only (Engine = $500);
//  - Audit is a CONTROL that is expected to pass: it recovers a self-referencing row as its own chain parent
//    (account-audit-logic.js:155-157, `byId.get(chain.rootId)`) and sums the newest same-date group
//    (account-audit-logic.js:812-815), so it reports $500 (an isolated synthetic calculation of this fixture returned $500);
//  - AR is the independently affected view: it derives its opening from the same ledger through legacy-obligations.js
//    (the self-referencing $500 parent is excluded at :36 by `!r.parent_invoice_id`, and getCurrentChainTargets,
//    payment-logic.js:149, loads only parent_invoice_id IS NULL), so it can report a different figure even when the engine
//    is right. That result says nothing about the engine.
// Account 9001 only (fixture account of the guarded scenarios database).
describe('A2 a2a-DEF-02 legacy self-referencing parent statement', function () {
   this.timeout(180000);
   let s, e, c, views;
   before(async () => {
      s = await new A2Scenario().boot();
      e = s.entityId;
      c = await s.customer('A2 DEF-02 self parent');
      const older = await insertParent(s, c, e, { number: 'A2-DEF02-OLD', date: ago(61), remaining: 300 });
      const newest = await insertParent(s, c, e, { number: 'A2-DEF02-NEW', date: ago(31), remaining: 500 });
      // Synthetic legacy shape (fixture-only bypass, same as the scenario time-shift helper): parent_invoice_id = own id.
      await fixtureMaintenance(s.db, ACCOUNT, t => t('customer_invoices').where({ account_id: ACCOUNT, customer_invoice_id: newest.customer_invoice_id }).update({ parent_invoice_id: newest.customer_invoice_id }));
      const stored = await s.db('customer_invoices').where({ account_id: ACCOUNT, customer_invoice_id: newest.customer_invoice_id }).first();
      expect(stored.parent_invoice_id, 'precondition: self-referencing parent').to.equal(newest.customer_invoice_id);
      expect(older.customer_invoice_id, 'precondition: older parent is a different, plain root').to.not.equal(newest.customer_invoice_id);
      views = await threeViews(s, e, c);
   });
   after(async () => { if (s) await s.close(); });

   it('a2a-DEF-02 the self-referencing newest parent ($500) is the engine billed balance; the older $300 parent is rolled into it', () => {
      expect(views.engine.billed, `engine beginning balance (views: ${JSON.stringify(views)})`).to.equal(500);
   });

   it('a2a-DEF-02 (control, expected to pass) Account Audit reports the self-referencing $500 parent as the billed balance', () => {
      expect(views.audit.billed, `Audit outstanding (engine billed is ${views.engine.billed}; views: ${JSON.stringify(views)})`).to.equal(500);
   });

   it('a2a-DEF-02 (independent of the engine verdict) Accounts Receivable reports the self-referencing $500 parent as the opening balance', () => {
      expect(views.ar.error, `AR must not fail (views: ${JSON.stringify(views)})`).to.equal(undefined);
      expect(views.ar.total, `AR total_outstanding (engine billed is ${views.engine.billed}; views: ${JSON.stringify(views)})`).to.equal(500);
   });
});
