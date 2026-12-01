'use strict';
const { A2Scenario, ACCOUNT, ago, expect } = require('./_a2-fixture');
const { business, insertParent } = require('./_a2-views');
const invoiceService = require('../../src/endpoints/invoice/invoice-service');

// a2a-DEF-07 (latent): zeroOutAbsorbedInvoices without absorbedRootIDs falls back to an UPDATE of every older positive
// row of the customer (invoice-service.js:609-615, 631-634) with no billing_entity_id scope; writes run under the
// public search path, so the entity views do not filter them (auditContext.js:24-29). Both production callers pass the
// array (dataInsertionOrchestrator.js:135, void-rebill.js:158), so this only bites a direct/legacy call.
// The fallback must (1) really run for the issuing business (older same-business chain zeroed and marked) and
// (2) leave the other business alone. Account 9001 only.
describe('A2 a2a-DEF-07 absorption fallback must stay inside the new statement\'s business', function () {
   this.timeout(180000);
   let s, e, b, c;
   before(async () => {
      s = await new A2Scenario().boot();
      e = s.entityId;
      b = await business(s, 'ABSB', 'A2 DEF-07 Other Business');
      c = await s.customer('A2 DEF-07 two businesses');
   });
   after(async () => { if (s) await s.close(); });

   it('a2a-DEF-07 a default-business absorption zeroes its own older $40 chain and leaves the other business\'s $100 chain untouched', async () => {
      const other = await insertParent(s, c, b, { number: 'A2-DEF07-OTHER', date: ago(40), remaining: 100 });
      const older = await insertParent(s, c, e, { number: 'A2-DEF07-OLD', date: ago(30), remaining: 40 });
      const newParent = await insertParent(s, c, e, { number: 'A2-DEF07-NEW', date: ago(1), remaining: 50 });
      const created = id => s.db('customer_invoices').where({ account_id: ACCOUNT, customer_invoice_id: id }).first();
      const earlier = async (a, z) => (await s.db.raw('SELECT (SELECT created_at FROM customer_invoices WHERE customer_invoice_id = ?) < (SELECT created_at FROM customer_invoices WHERE customer_invoice_id = ?) AS earlier',
         [a.customer_invoice_id, z.customer_invoice_id])).rows[0].earlier;
      expect(await earlier(other, newParent), 'precondition: other business chain is older than the new parent').to.equal(true);
      expect(await earlier(older, newParent), 'precondition: same-business chain is older than the new parent').to.equal(true);
      expect(other.billing_entity_id, 'precondition: other business').to.equal(b);
      expect(older.billing_entity_id, 'precondition: issuing business').to.equal(e);
      expect(newParent.billing_entity_id, 'precondition: issuing business').to.equal(e);

      await invoiceService.zeroOutAbsorbedInvoices(s.db, ACCOUNT, c.id, newParent);

      const marker = `[absorbed_by:A2-DEF07-NEW@${ago(1)}]`;
      const absorbed = await created(older.customer_invoice_id);
      expect(Number(absorbed.remaining_balance_on_invoice), 'issuing business: older chain is absorbed (the fallback ran)').to.equal(0);
      expect(absorbed.notes, 'issuing business: absorption marker').to.equal(marker);
      const untouched = await created(other.customer_invoice_id);
      expect(Number(untouched.remaining_balance_on_invoice), 'other business remaining').to.equal(100);
      expect(untouched.notes, 'other business marker').to.equal(null);
   });
});
