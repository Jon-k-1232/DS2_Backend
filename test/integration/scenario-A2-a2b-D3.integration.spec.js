'use strict';
const { A2Scenario, ACCOUNT, ago, today, expect } = require('./_a2-fixture');
const { fixtureMaintenance } = require('./_sent-fixture');
const { threeViews } = require('./_a2-views');

// a2b-D3: one auto 'Retainer' payment ([retainer_draw:D]) that funds two unbilled charges which straddle the
// work-through date. The engine keeps a payment out of the period when ANY of its linked unbilled charges is outside
// it (invoice-service.js:39-44 comment, :385-386 whereNotExists), so it prices only the in-period charge: $25. The
// audit looks at the FIRST unbilled charge of the draw only (account-audit-logic.js:864-874), finds it inside the
// period and subtracts the whole -$50 draw: $25 - $50 = -$25. A draw shared by two charges is a legacy shape (the app
// writes one draw per entry), so the fixture builds it from a real funded entry plus a guarded fixture edit.
// Expected: the next statement is $25 in BOTH views that price unbilled work, and nothing is billed yet in all three.
// Account 9001 only.
describe('A2 a2b-D3 one retainer draw funding two charges that straddle the work-through date', function () {
   this.timeout(180000);
   let s, e, c;
   before(async () => {
      s = await new A2Scenario().boot();
      e = s.entityId;
      c = await s.customer('A2 D3 shared draw');
   });
   after(async () => { if (s) await s.close(); });

   it('a2b-D3 a shared -$50 draw whose $25 charges are dated 60 and 30 days ago, with work through 45 days ago, prices the next statement at $25 in Engine and Audit', async () => {
      const job = await s.job(c);
      const root = await s.retainer(c, 50);
      const t1 = await s.work(c, job, 25, { transactionDate: ago(60), selectedRetainerID: root.retainer_id });
      const first = await s.db('customer_transactions').where({ account_id: ACCOUNT, transaction_id: t1.transaction_id }).first();
      const drawId = first.retainer_id;
      expect(drawId, 'precondition: the first charge is funded by a draw snapshot of the retainer').to.be.a('number');
      const payments = await s.db('customer_payments').where({ account_id: ACCOUNT, customer_id: c.id });
      expect(payments, 'precondition: one auto retainer-draw payment').to.have.lengthOf(1);

      // Make the draw shared: a second charge on the same draw, and the draw/payment sized to fund both.
      const { transaction_id, ...copy } = first;
      await fixtureMaintenance(s.db, ACCOUNT, async t => {
         await t('customer_transactions').insert({ ...copy, transaction_date: ago(30), detailed_work_description: 'A2 D3 second funded charge' });
         await t('customer_payments').where({ account_id: ACCOUNT, payment_id: payments[0].payment_id }).update({ payment_amount: -50 });
         await t('customer_retainers_and_prepayments').where({ account_id: ACCOUNT, retainer_id: drawId }).update({ current_amount: 0, is_retainer_active: false });
      });

      // Stored links and dates.
      const charges = (await s.db.raw('SELECT transaction_id, retainer_id, customer_invoice_id, is_transaction_billable, total_transaction::text AS amount, transaction_date::text AS day FROM customer_transactions WHERE account_id = ? AND customer_id = ? ORDER BY transaction_date, transaction_id', [ACCOUNT, c.id])).rows;
      expect(charges.map(r => [r.day, r.amount, r.retainer_id, r.customer_invoice_id, r.is_transaction_billable]),
         'precondition: two unbilled billable $25 charges on the same draw, dated 60 and 30 days ago')
         .to.deep.equal([[ago(60), '25.00', drawId, null, true], [ago(30), '25.00', drawId, null, true]]);
      const draw = await s.db('customer_payments').where({ account_id: ACCOUNT, payment_id: payments[0].payment_id }).first();
      expect(draw.note, 'precondition: the payment carries the draw marker').to.contain(`[retainer_draw:${drawId}]`);
      expect(Number(draw.payment_amount), 'precondition: -$50 draw payment').to.equal(-50);
      expect(draw.customer_invoice_id, 'precondition: draw payment not billed').to.equal(null);

      const period = { billingDate: today(), workThroughDate: ago(45) };
      const v = await threeViews(s, e, c, period);
      const message = `views at work-through ${period.workThroughDate}: ${JSON.stringify(v)}`;
      expect(v.ar.error, `AR must not fail (${message})`).to.equal(undefined);
      expect(v.engine.next, `Engine next statement (${message})`).to.equal(25);
      expect(v.audit.next, `Audit next statement (${message})`).to.equal(25);
      expect([v.engine.billed, v.audit.billed, v.ar.total], `already billed, Engine / Audit / AR (${message})`).to.deep.equal([0, 0, 0]);
   });
});
