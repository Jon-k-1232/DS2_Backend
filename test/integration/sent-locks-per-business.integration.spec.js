'use strict';
const { PathScenario, expect, ok } = require('./_path-matrix');
const { ago, money } = require('./_scenario');
const { fixtureMaintenance } = require('./_sent-fixture');
const { S3Client } = require('@aws-sdk/client-s3');

const ACCOUNT = 1, ACTOR = 1;

// a2b-D6(b), migration 063: a statement membership locks a record only for the business that
// issued the statement. Synthetic scenario data only (account 1 of the scenario database).
describe('063 sent-invoice locks are per business', function () {
   this.timeout(180000);
   let s, a, b;
   const req = (method, url, body) => s.request[method](url).set('Authorization', `Bearer ${s.token('sa')}`).send(body);
   const insertParent = async (c, entityId, { number, date, remaining }) => (await s.db('customer_invoices').insert({
      account_id: ACCOUNT, customer_id: c.id, customer_info_id: c.info.customer_info_id, billing_entity_id: entityId, invoice_number: number,
      invoice_date: date, due_date: date, beginning_balance: 0, total_charges: remaining, total_payments: 0, total_write_offs: 0, total_retainers: 0,
      total_amount_due: remaining, remaining_balance_on_invoice: remaining, is_invoice_paid_in_full: remaining === 0, created_by_user_id: ACTOR
   }).returning('*'))[0];
   const locked = async (table, id) => (await s.db.raw('SELECT ds2_locked_invoice(?::text, ?::integer, ?::integer) AS number', [table, id, ACCOUNT])).rows[0].number;

   before(async () => {
      s = await new PathScenario().boot();
      a = (await s.db('billing_entities').where({ account_id: ACCOUNT, is_default: true }).first()).billing_entity_id;
      b = ok(await req('post', '/billing-entities', { name: 'A2 063 Business B', legal_name: 'A2 063 Business B', invoice_prefix: 'LCKB',
         reason: 'Synthetic per-business lock fixture' })).entity.billing_entity_id;
   });
   after(async () => { if (s) await s.close(); });

   // Fixture: business A's statement whose (pre-fix, unscoped) capture froze the client's payments
   // in BOTH businesses. That evidence stays; B's payment is no longer locked by A, so B's finalize
   // can stamp it, while A's own member stays locked.
   it('an existing business-A membership of a business-B payment no longer locks it; A\'s own member stays locked', async () => {
      const c = await s.customer('A2 063 two businesses');
      const statement = await insertParent(c, a, { number: 'A2-063-A', date: ago(5), remaining: 100 });
      const payment = entityId => ({ account_id: ACCOUNT, customer_id: c.id, billing_entity_id: entityId, payment_date: ago(6), payment_amount: -10,
         form_of_payment: 'Check', payment_reference_number: 'A2-063', is_transaction_billable: true, created_by_user_id: ACTOR });
      let own, other;
      await fixtureMaintenance(s.db, ACCOUNT, async trx => {
         [own] = await trx('customer_payments').insert(payment(a)).returning('*');
         [other] = await trx('customer_payments').insert(payment(b)).returning('*');
         await trx('invoice_issues').insert({ account_id: ACCOUNT, invoice_id: statement.customer_invoice_id, customer_id: c.id, invoice_number: 'A2-063-A',
            issued_by: ACTOR, artifact_key: 'a2-063/statement.pdf', payload: JSON.stringify({ legacy: true }), billing_entity_id: a });
         await trx('invoice_statement_members').insert([own, other].map(row => ({ account_id: ACCOUNT, invoice_id: statement.customer_invoice_id,
            table_name: 'customer_payments', record_id: row.payment_id, snapshot: JSON.stringify(row) })));
      });
      const members = await s.db('invoice_statement_members').where({ account_id: ACCOUNT, invoice_id: statement.customer_invoice_id }).orderBy('record_id');
      expect(members.map(m => m.record_id), 'precondition: A\'s issue froze both payments').to.deep.equal([own.payment_id, other.payment_id].sort((x, y) => x - y));

      expect(await locked('customer_payments', own.payment_id), 'same-business member stays locked').to.equal('A2-063-A');
      expect(await locked('customer_payments', other.payment_id), 'the other business\'s member is not locked by A').to.equal(null);

      // B's finalize stamps its payment with B's new statement: no longer refused with A's lock.
      const bStatement = await insertParent(c, b, { number: 'A2-063-B', date: ago(1), remaining: 0 });
      await s.db('customer_payments').where({ account_id: ACCOUNT, payment_id: other.payment_id }).update({ customer_invoice_id: bStatement.customer_invoice_id });
      expect((await s.db('customer_payments').where({ payment_id: other.payment_id }).first()).customer_invoice_id).to.equal(bStatement.customer_invoice_id);

      // A's member is still refused the same change.
      let refused = null;
      try { await s.db('customer_payments').where({ account_id: ACCOUNT, payment_id: own.payment_id }).update({ payment_reference_number: 'A2-063-EDIT' }); } catch (e) { refused = e; }
      expect(refused && refused.message).to.match(/locked: part of sent invoice A2-063-A/);
      // The immutable issue evidence is unchanged.
      expect((await s.db('invoice_statement_members').where({ account_id: ACCOUNT, invoice_id: statement.customer_invoice_id })).length).to.equal(2);
   });

   // The same client finalized in both businesses at once. Both runs read and render before
   // either commits (each waits at its PDF upload until the other arrives, as in
   // scenario-lifecycle-11's collide), so each commit meets the other's fresh writes.
   it('finalizes the same client concurrently in two businesses: no cross-business lock refusal, both statements commit, each stamps and locks only its own rows', async () => {
      const c = await s.customer('A2 063 concurrent finalize');
      const j = await s.job(c);
      // Per business: plain work plus work drawn from that business's retainer (an
      // uninvoiced auto 'Retainer' payment that finalize stamps onto the new statement).
      const plan = { [a]: { work: 100, drawn: 40, hold: 100 }, [b]: { work: 250, drawn: 30, hold: 50 } };
      const work = {};
      for (const entityId of [a, b]) {
         const { work: amount, drawn, hold } = plan[entityId];
         const retainer = await s.retainer(c, hold, { entityId });
         work[entityId] = [await s.work(c, j, amount, { entityId }), await s.work(c, j, drawn, { entityId, selectedRetainerID: retainer.retainer_id })];
      }
      const draws = await s.db('customer_payments').where({ account_id: ACCOUNT, customer_id: c.id }).whereNull('customer_invoice_id');
      const drawOf = entityId => draws.find(p => money(-p.payment_amount) === plan[entityId].drawn);
      for (const entityId of [a, b]) expect(drawOf(entityId), `business ${entityId} retainer draw`).to.exist;

      const send = S3Client.prototype.send; let uploads = 0, release;
      const gate = new Promise(resolve => { release = resolve; });
      const timer = setTimeout(release, 10000);
      let results;
      try {
         S3Client.prototype.send = async function (command, ...args) {
            if (command.constructor.name === 'PutObjectCommand' && command.input.Key.includes('/invoice_images/')) {
               uploads++; if (uploads === 2) release(); await gate;
            }
            return send.call(this, command, ...args);
         };
         results = await Promise.all([a, b].map(entityId =>
            s.post('/invoices/createInvoice/1/1', s.configuration([c], { isFinalized: true, isCsvOnly: true, entityId })).then(r => r)));
      } finally { clearTimeout(timer); release(); S3Client.prototype.send = send; }
      expect(uploads, 'both runs rendered before either committed').to.equal(2);
      // The client-wide stale-ledger check may refuse the run that commits second (409, nothing finalized): that is the
      // documented safe outcome, and a re-run must then succeed. What must never happen is the a2b-D6(b) refusal
      // "locked: part of sent invoice <the other business's number>".
      for (let i = 0; i < results.length; i++) {
         if (results[i].status !== 409) continue;
         expect(results[i].body.message, `business ${[a, b][i]} refusal`).to.match(/changed while the statements were being generated/);
         expect(results[i].body.message, `business ${[a, b][i]} refusal`).to.not.match(/locked/i);
         results[i] = await s.post('/invoices/createInvoice/1/1', s.configuration([c], { isFinalized: true, isCsvOnly: true, entityId: [a, b][i] }));
      }
      const [bodyA, bodyB] = results.map((r, i) => ok(r, `finalize business ${[a, b][i]}`));
      expect(bodyA.invoicesWithDetail[0].invoiceTotal).to.equal(plan[a].work);
      expect(bodyB.invoicesWithDetail[0].invoiceTotal).to.equal(plan[b].work);
      expect(bodyB.invoicesWithDetail[0].invoiceNumber).to.match(/^LCKB-/);

      const parents = await s.db('customer_invoices').where({ account_id: ACCOUNT, customer_id: c.id }).whereNull('parent_invoice_id');
      expect(parents.map(p => p.billing_entity_id).sort((x, y) => x - y)).to.deep.equal([a, b].sort((x, y) => x - y));
      const statementOf = entityId => parents.find(p => p.billing_entity_id === entityId);
      const issues = await s.db('invoice_issues').where({ account_id: ACCOUNT, customer_id: c.id });
      expect(issues.map(i => i.invoice_id).sort((x, y) => x - y)).to.deep.equal(parents.map(p => p.customer_invoice_id).sort((x, y) => x - y));

      for (const [entityId, otherId] of [[a, b], [b, a]]) {
         const statement = statementOf(entityId), other = statementOf(otherId);
         expect(issues.find(i => i.invoice_id === statement.customer_invoice_id).billing_entity_id).to.equal(entityId);
         // Payment stamps: the business's draw is on its own statement, never the other one.
         const draw = await s.db('customer_payments').where({ payment_id: drawOf(entityId).payment_id }).first();
         expect(draw.customer_invoice_id, `business ${entityId} draw stamp`).to.equal(statement.customer_invoice_id);
         for (const row of work[entityId]) {
            expect((await s.db('customer_transactions').where({ transaction_id: row.transaction_id }).first()).customer_invoice_id).to.equal(statement.customer_invoice_id);
         }
         // Lock memberships: exactly this business's payment and work.
         const members = await s.db('invoice_statement_members').where({ account_id: ACCOUNT, invoice_id: statement.customer_invoice_id });
         const ids = table => members.filter(m => m.table_name === table).map(m => Number(m.record_id)).sort((x, y) => x - y);
         expect(ids('customer_payments'), `business ${entityId} payment members`).to.deep.equal([drawOf(entityId).payment_id]);
         expect(ids('customer_transactions'), `business ${entityId} work members`).to.deep.equal(work[entityId].map(r => r.transaction_id).sort((x, y) => x - y));
         expect(ids('customer_payments')).to.not.include(drawOf(otherId).payment_id);
         expect(await locked('customer_payments', drawOf(entityId).payment_id)).to.equal(statement.invoice_number);
         expect(await locked('customer_payments', drawOf(entityId).payment_id)).to.not.equal(other.invoice_number);
      }
   });
});
