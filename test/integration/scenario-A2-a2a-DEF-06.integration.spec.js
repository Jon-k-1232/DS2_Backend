'use strict';
const { A2Scenario, ACCOUNT, U, expect } = require('./_a2-fixture');
const { money } = require('./_a2-views');
const { updatePaymentCore } = require('../../src/endpoints/payments/payment-logic');
const { restoreDataTypesPaymentsTableOnUpdate } = require('../../src/endpoints/payments/paymentsObjects');

// a2a-DEF-06: the statement's retainer-applied total is the sum of uninvoiced payments whose form_of_payment is
// exactly 'Retainer' or 'Prepayment' (paymentsCalculations.js:22-23), but updatePaymentCore lets a metadata-only
// edit overwrite form_of_payment on an auto retainer-draw payment (payment-logic.js:1001). Each edit is made on its OWN
// client (a rough draft, not finalized before the edit) so that finalizing one edit's statement cannot lock the next, and
// each is judged against the method stored just before it. The statement is rendered and checked after EACH edit.
// An accepted edit may store the requested method as typed or canonicalised ('retainer' -> 'Retainer'): the total must no
// longer depend on the editable label. A refused edit must leave the previous method untouched. What counts as a refusal
// is a ledger-rule refusal, never an unexpected failure: the route answers an unexpected exception exactly as it answers a
// business-rule refusal, HTTP 200 with body status 500 (payments-router.js:137-144), so that ambiguous answer is replayed
// through updatePaymentCore with the same fields and must throw a typed business-rule error (ruleError sets isLedgerRule,
// ledger-helpers.js:38-44); an untyped throw or a successful replay fails the test. HTTP 409 (RECEIPT_APPLICATION_LOCKED,
// SPLIT_PAYMENT) is a typed refusal; HTTP 400 (malformed request) and 5xx never count as a refusal. Error wording is not
// matched. The billing assertions are the -$200 retainer-applied statement component and the printed $200 application.
// A fully exhausted retainer lists no record on the statement, so templateOneTotals.js:11 shows the retainer summary
// only while retainerAppliedToInvoice is nonzero: with a $200 retainer drawn to $0 the printed summary must still show
// the $200 application. Account 9001 only.
describe('A2 a2a-DEF-06 retainer draw payment relabelled by a metadata-only edit', function () {
   this.timeout(180000);
   let s;
   before(async () => { s = await new A2Scenario().boot(); });
   after(async () => { if (s) await s.close(); });

   // A client with a $200 retainer fully drawn by $200 of work, plus $50 of ordinary work, nothing finalized.
   const drawnClient = async name => {
      const c = await s.customer(name);
      const job = await s.job(c);
      const retainer = await s.retainer(c, 200);
      await s.work(c, job, 200, { selectedRetainerID: retainer.retainer_id });
      await s.work(c, job, 50);
      const draws = await s.db('customer_payments').where({ account_id: ACCOUNT, customer_id: c.id }).whereNotNull('retainer_id');
      expect(draws, `precondition (${name}): one auto retainer-draw payment`).to.have.lengthOf(1);
      const draw = draws[0];
      expect(draw.form_of_payment, `precondition (${name}): method`).to.equal('Retainer');
      expect(money(draw.payment_amount), `precondition (${name}): -$200 draw`).to.equal(-200);
      expect(draw.customer_invoice_id, `precondition (${name}): not yet on a statement`).to.equal(null);
      const before = await s.preview(c);
      expect(money(before.payments.retainerPaymentTotal), `precondition (${name}): preview shows the draw`).to.equal(-200);
      expect(money(before.invoiceTotal), `precondition (${name}): $250 of work less the $200 draw`).to.equal(50);
      expect(money(before.retainers.retainerTotal), `precondition (${name}): the retainer is exhausted`).to.equal(0);
      expect(before.retainers.retainerRecords, `precondition (${name}): an exhausted retainer lists no record`).to.have.lengthOf(0);
      return { c, draw };
   };

   it('a2a-DEF-06 a $200 retainer draw that exhausts a $200 retainer stays a -$200 retainer-applied total and a printed $200 application after its payment method is edited', async () => {
      for (const method of ['Check', 'retainer']) {
         const { c, draw } = await drawnClient(`A2 DEF-06 retainer draw (${method})`);
         const storedDraw = () => s.db('customer_payments').where({ account_id: ACCOUNT, payment_id: draw.payment_id }).first();
         const previous = (await storedDraw()).form_of_payment;

         // Same amount, only the method changes.
         const res = await s.put(`/payments/updatePayment${U}`, { payment: { paymentID: draw.payment_id, unitCost: 200, formOfPayment: method } });
         const bodyStatus = Number(res.body && res.body.status);
         const outcome = `edit from "${previous}" to "${method}" answered HTTP ${res.status} / body status ${bodyStatus}: ${JSON.stringify(res.body).slice(0, 300)}`;
         let accepted;
         if (res.status === 200 && bodyStatus === 200) {
            accepted = true;
         } else if (res.status === 409) {
            accepted = false; // typed conflict: RECEIPT_APPLICATION_LOCKED / SPLIT_PAYMENT (payments-router.js:139-143)
         } else {
            // HTTP 200 with body status 500 is also what an unexpected exception looks like, so replay the same edit through the
            // core and require a typed ledger-rule refusal. Any other HTTP status (400 malformed, 5xx) is not a refusal at all.
            expect([res.status, bodyStatus], `the edit request must reach the ledger rules (${outcome})`).to.deep.equal([200, 500]);
            let thrown = null;
            try {
               await updatePaymentCore(s.db, { accountId: ACCOUNT, paymentFields: { ...restoreDataTypesPaymentsTableOnUpdate({ paymentID: draw.payment_id, unitCost: 200, formOfPayment: method, accountID: ACCOUNT }), account_id: ACCOUNT } });
            } catch (error) {
               thrown = error;
            }
            expect(thrown, `the route reported a failure but the same edit succeeds in updatePaymentCore: a broken handler is not a refusal (${outcome})`).to.not.equal(null);
            expect(thrown.isLedgerRule, `the refusal must be a typed business-rule error, not an unexpected exception (${outcome}; threw: ${thrown && thrown.message})`).to.equal(true);
            accepted = false;
         }

         const stored = await storedDraw();
         if (accepted) {
            // The requested method may be stored as typed or canonicalised; either is acceptable.
            expect(String(stored.form_of_payment).toLowerCase(), `an accepted edit stores the requested method, possibly canonicalised (${outcome})`).to.equal(method.toLowerCase());
         } else {
            expect(stored.form_of_payment, `a refused edit leaves the previous method untouched (${outcome})`).to.equal(previous);
         }

         // The billing assertions, for this edit: the retainer-applied component is still -$200 ...
         const preview = await s.preview(c);
         expect(money(preview.payments.retainerPaymentTotal), `retainerPaymentTotal after the method is edited to "${method}" (${outcome})`).to.equal(-200);

         // ... and the statement as sent prints the $200 application.
         const body = await s.finalize([c]);
         const parent = await s.newestParent(c);
         const files = await s.files(body.fileLocation || parent.invoice_file_location);
         const pdfKey = Object.keys(files).find(key => key.endsWith(`_customer_${c.id}.pdf`));
         expect(pdfKey, `${method}: ${Object.keys(files).join(',')}`).to.exist;
         const text = s.pdf(files[pdfKey]);
         expect(text, `printed retainer summary after the edit to "${method}" (${outcome})`).to.include('Retainer/ Pre-Payment Applied to Invoice: -200.00');
      }
   });
});
