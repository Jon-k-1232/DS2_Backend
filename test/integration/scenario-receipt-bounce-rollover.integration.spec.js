'use strict';
const { randomUUID } = require('crypto');
const { PathScenario, expect, ok } = require('./_path-matrix');
const { today } = require('./_scenario');

describe('bounced receipt revision after statement rollover', function () {
   this.timeout(180000);
   let s;
   before(async () => { s = await new PathScenario().boot(); });
   after(async () => { if (s) await s.close(); });

   it('revises the statement that showed the check and restores the debt once on the live carrier', async () => {
      const { billing_entity_id: entityId } = await s.db('billing_entities').where({ account_id: 1, is_default: true }).first();
      const c = await s.customer('Returned check after rollover'), job = await s.job(c);
      const open = async () => ok(await s.get(`/payments/open-obligations?customerId=${c.id}&entityId=${entityId}`));
      const bill = async amount => {
         await s.work(c, job, amount, { entityId });
         return (await s.finalize([c], { entityId, allowSameDayRebill: true })).committedInvoices[0].customer_invoice_id;
      };
      const post = (path, body, key = randomUUID()) => s.post(path, body).set('Idempotency-Key', key);
      await bill(100);
      const state = await open();
      const { receipt } = ok(await post('/payments/receipts', { customerId: c.id, entityId, amount: 40, date: today(),
         method: 'check', reference: 'ROLLOVER-40', ledgerFingerprint: state.ledgerFingerprint,
         allocations: [{ obligationId: state.obligations[0].obligation_id, amount: 40 }] }));
      const path = `/payments/receipts/${receipt.receipt_id}`;
      const body = async extra => ({ reason: 'Returned check', ledgerFingerprint: ok(await s.get(path)).ledgerFingerprint, ...extra });

      const credited = await bill(10);
      const original = await s.db('invoice_revisions').where({ invoice_id: credited, revision: 0 }).first();
      expect(Number(original.issued_amount)).to.equal(70);
      const flagged = ok(await post(path + '/exceptions', await body({ condition: 'bounced_check' })));
      expect(flagged.exceptions.map(e => e.invoiceId)).to.deep.equal([credited]);

      const live = await bill(20);
      const reversed = ok(await post(path + '/reversals', await body({})));
      expect(reversed.reversals).to.have.length(1);
      expect(reversed.reversals[0]).to.include({ carrying_invoice_id: live, direction: -1, amount: '40.00' });
      expect((await open()).billedCents).to.equal(13000);

      const input = await body({ action: 'revision' }), key = randomUUID();
      const resolve = () => post(path + '/resolve', input, key);
      await s.queryFault(/insert into "invoice_revisions"/, () => s.refused(resolve, 500, 500, /retry/i));
      const done = ok(await resolve());
      expect(done.results).to.have.length(1);
      expect(done.results[0]).to.include({ revision: 1, state: 'resolved_revision', issued_amount: 110 });
      expect(ok(await resolve())).to.deep.equal(done);
      const revisions = await s.db('invoice_revisions').whereIn('invoice_id', [credited, live]).where('revision', '>', 0);
      expect(revisions.map(r => r.invoice_id)).to.deep.equal([credited]);
      expect(await s.db('invoice_revisions').where({ invoice_id: credited, revision: 0 }).first()).to.deep.equal(original);
      const detail = ok(await s.get(path));
      expect(detail.events.filter(e => e.kind === 'resolved_revision')).to.have.length(1);
      expect(detail.applications.filter(a => a.direction === -1)).to.have.length(1);
      await s.check(c, { n: 130, b: 130 });
   });
});
