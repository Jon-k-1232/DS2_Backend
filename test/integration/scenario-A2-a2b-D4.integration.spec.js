'use strict';
const { A2Scenario, ACCOUNT, U, JOB_TYPE_2, expect } = require('./_a2-fixture');
const { business } = require('./_a2-views');

// a2b-D4: a business may be deactivated once nothing is open (business-deactivation-guards). A check that paid its
// statement can still bounce, and decision 5 requires the flagged reversal to work. The reversal inserts new
// payment/snapshot rows into the now-inactive business, and the entity guard (030/058: 'Billing entity is inactive',
// unless ds2.reason is set) refuses them. The reversal-success claim is PLAUSIBLE and is the only thing tested here.
// The "mislabeled SENT_INVOICE_LOCKED" claim is FALSE for this route: the flag/reverse/resolve routes use their own
// exceptionHandler (invoice-router.js:854-864), whose local catch answers with `code: err.code` and the original message
// (409 for P0409, line 861-862), so an inactive-business P0409 is returned as 'P0409' and never reaches the app-level
// handler at app.js:199-200 that does the SENT_INVOICE_LOCKED relabel. No test for the label.
// Account 9001 only.
describe('A2 a2b-D4 bounced check on a statement of a deactivated business', function () {
   this.timeout(180000);
   let s, b, c, receipt, statement;
   before(async () => {
      s = await new A2Scenario().boot();
      b = await business(s, 'BOUNCE', 'A2 D4 Business');
      c = await s.customer('A2 D4 bounced check');
      const job = await s.job(c, JOB_TYPE_2, b);
      await s.work(c, job, 500, { entityId: b });
      await s.finalize([c], { entityId: b });
      const inv1 = await s.newestParent(c, b);
      receipt = (await s.pay(c, 500, { entityId: b, selectedInvoiceID: inv1.customer_invoice_id })).row;
      // The second statement lists the receipt as a member, which is what the exception flag requires.
      await s.finalize([c], { entityId: b, allowSameDayRebill: true });
      statement = await s.newestParent(c, b);
   });
   after(async () => { if (s) await s.close(); });

   it('a2b-D4 the flagged $500 reversal succeeds after the business was deactivated', async () => {
      expect(Number(receipt.payment_amount), 'precondition: $500 receipt').to.equal(-500);
      expect(Number(statement.remaining_balance_on_invoice), 'precondition: nothing open, so deactivation is allowed').to.equal(0);
      const entity = await s.db('billing_entities').where({ account_id: ACCOUNT, billing_entity_id: b }).first();
      const deactivated = await s.req('patch', `/billing-entities/${b}`, { active: false, expectedVersion: entity.version, reason: 'Close business' });
      expect(deactivated.status, `precondition: business deactivated: ${JSON.stringify(deactivated.body)}`).to.equal(200);
      expect((await s.db('billing_entities').where({ account_id: ACCOUNT, billing_entity_id: b }).first()).active, 'precondition: inactive').to.equal(false);

      const base = `/invoices/${statement.customer_invoice_id}/exceptions`;
      const flagged = await s.post(`${base}${U}`, { condition: 'bounced_check', reason: 'Check returned by the bank', paymentIds: [receipt.payment_id] });
      expect(flagged.status, `flag: ${JSON.stringify(flagged.body)}`).to.equal(200);
      const reversed = await s.post(`${base}/${flagged.body.exception_id}/reverse${U}`);
      expect(reversed.status, `reverse: ${JSON.stringify(reversed.body)}`).to.equal(200);
      const reversals = await s.db('customer_payments').where({ account_id: ACCOUNT, customer_id: c.id }).where('payment_amount', '>', 0);
      expect(reversals, 'one positive reversal restores the debt').to.have.lengthOf(1);
      expect(Number(reversals[0].payment_amount)).to.equal(500);
   });
});
