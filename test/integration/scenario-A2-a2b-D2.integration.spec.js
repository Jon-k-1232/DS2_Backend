'use strict';
const { A2Scenario, ACCOUNT, ACTOR, U, ago, expect } = require('./_a2-fixture');
const { fixtureMaintenance } = require('./_sent-fixture');
const { threeViews, insertParent, money } = require('./_a2-views');
const ctx = require('../../src/endpoints/billingEntities/entity-context');
const { lockAccount } = require('../../src/endpoints/billingEntities/entities-service');
const legacy = require('../../src/endpoints/payments/legacy-obligations');

// a2b-D2: a client whose newest chain carries an absorbed_by marker with no newer parent is a ledger inconsistency.
// Refusing NEW money for it is by design (payment-logic.js:136-141, :168-173) - that guard governs posting, not the
// read views. Observed in the code:
//  - Engine drops the chain (outstandingInvoicesCalculations.js:58-59, `!/absorbed_by:/`) -> billed $0.00;
//  - Audit keeps its remaining (account-audit-logic.js:808-820) -> $200.00;
//  - with no ar_derivations, AR plans the client through getCurrentChainTargets (legacy-obligations.js:78), which throws
//    (payment-logic.js:168-173), so the AR report for the WHOLE account fails with 422.
// The test has two phases that use two different clients, so the marker is the only thing phase 2 changes:
//  Phase 2 (converted client): the $200 chain is healthy (no marker) and the client is converted by the application's own
//    derivation, legacy.ensure (legacy-obligations.js:86-91), which writes the ar_derivations manifest, its hash and the
//    $200 ar_obligations row from the chain. Engine, Audit and AR are verified to report $200 while the chain is healthy.
//    Then ONLY the chain's notes are set to the absorption marker (the row is compared field by field, and the derivation
//    and obligation rows are unchanged). The $200 is still the same collectible debt, so Engine, Audit and AR must all
//    still report $200.
//  Phase 1 (unconverted client, no derivation): one inconsistent client must not take down the account's AR report; the
//    healthy client keeps exactly $100. It runs after phase 2 because an unconverted marked client makes the whole-account
//    AR read fail, which would also hide phase 2's AR figure.
// ensure() is the application's own derivation; it runs in an ordinary entity-scoped transaction (entity context, account
// lock, no session_replication_role bypass), so the scope guards and audit capture on ar_derivations / ar_obligations apply.
// Fixture maintenance (the guarded bypass) is reserved for the one change under test, the notes marker on the chain row. No
// subledger row is hand-written. Both phase results are evaluated first and asserted together so one failure cannot hide
// the other. Account 9001 only.
describe('A2 a2b-D2 one inconsistent client: the three views agree and the account AR report survives', function () {
   this.timeout(180000);
   let s, e, converted, unconverted, healthy;
   const MARKER = '[absorbed_by:INV-2099-00001@2099-01-01]';
   before(async () => {
      s = await new A2Scenario().boot();
      e = s.entityId;
      converted = await s.customer('A2 D2 converted client');
      unconverted = await s.customer('A2 D2 unconverted client');
      healthy = await s.customer('A2 D2 healthy client');
   });
   after(async () => { if (s) await s.close(); });

   it('a2b-D2 Engine = Audit = AR = $200 for a derived client whose healthy chain is then marked absorbed with no replacement, and the AR aging route still lists the healthy $100 client while an unconverted client has the same marked chain', async () => {
      // Phase 2 set-up: a healthy $200 chain, converted through the application's own derivation.
      const chain = await insertParent(s, converted, e, { number: 'A2-D2-CONV', date: ago(10), remaining: 200 });
      await insertParent(s, healthy, e, { number: 'A2-D2-OK', date: ago(10), remaining: 100 });
      expect(chain.notes, 'precondition: the chain starts without a marker').to.equal(null);
      // An ordinary entity-scoped transaction, exactly as a receipt command opens one (receipts-service.js:21-24, :103): the
      // ar_scope_guard triggers (migration 038:85-100) and the audit capture run, nothing is bypassed.
      await ctx.run(e, () => s.db.transaction(async trx => {
         await lockAccount(trx, ACCOUNT, ACTOR, 'Derive the legacy obligation for the audit2 reproduction');
         await legacy.ensure(trx, { accountId: ACCOUNT, customerId: converted.id, entityId: e });
      }));

      const derivations = await s.db('ar_derivations').where({ account_id: ACCOUNT, customer_id: converted.id, billing_entity_id: e });
      expect(derivations, 'precondition: one derivation written by legacy.ensure').to.have.lengthOf(1);
      expect(derivations[0].manifest_sha256, 'precondition: a real manifest hash, not a placeholder').to.match(/^[0-9a-f]{64}$/);
      const obligations = await s.db('ar_obligations').where({ account_id: ACCOUNT, customer_id: converted.id, billing_entity_id: e }).orderBy('obligation_id');
      expect(obligations.map(o => [Number(o.amount), o.original_invoice_id]), 'precondition: one $200 obligation derived from the chain').to.deep.equal([[200, chain.customer_invoice_id]]);

      // The three views agree on the healthy chain.
      const healthyViews = await threeViews(s, e, converted);
      const healthyMessage = `views with the healthy chain: ${JSON.stringify(healthyViews)}`;
      expect(healthyViews.ar.error, `AR must not fail (${healthyMessage})`).to.equal(undefined);
      expect([healthyViews.engine.billed, healthyViews.audit.billed, healthyViews.ar.total], `Engine / Audit / AR before the marker (${healthyMessage})`).to.deep.equal([200, 200, 200]);

      // Change only the absorption marker.
      const beforeChain = await s.db('customer_invoices').where({ account_id: ACCOUNT, customer_invoice_id: chain.customer_invoice_id }).first();
      await fixtureMaintenance(s.db, ACCOUNT, trx => trx('customer_invoices').where({ account_id: ACCOUNT, customer_invoice_id: chain.customer_invoice_id }).update({ notes: MARKER }));
      const afterChain = await s.db('customer_invoices').where({ account_id: ACCOUNT, customer_invoice_id: chain.customer_invoice_id }).first();
      expect(afterChain, 'precondition: the marker is the only change to the chain row').to.deep.equal({ ...beforeChain, notes: MARKER });
      expect(await s.db('customer_invoices').where({ account_id: ACCOUNT, invoice_number: 'INV-2099-00001' }), 'precondition: no replacement statement exists').to.have.lengthOf(0);
      // The complete derivation and obligation rows equal the values saved before the marker changed.
      expect(await s.db('ar_derivations').where({ account_id: ACCOUNT, customer_id: converted.id, billing_entity_id: e }), 'precondition: derivation row unchanged').to.deep.equal(derivations);
      expect(await s.db('ar_obligations').where({ account_id: ACCOUNT, customer_id: converted.id, billing_entity_id: e }).orderBy('obligation_id'), 'precondition: obligation rows unchanged').to.deep.equal(obligations);
      const v = await threeViews(s, e, converted);
      const message = `views with the marked chain: ${JSON.stringify(v)}`;
      const phase2 = { engine: v.engine.billed, audit: v.audit.billed, ar: v.ar.error === undefined ? v.ar.total : `error: ${v.ar.error}` };

      // Phase 1: a second client with the same marked chain and no derivation, then the account AR report.
      const marked = await insertParent(s, unconverted, e, { number: 'A2-D2-ABS', date: ago(10), remaining: 200, notes: MARKER });
      const stored = await s.db('customer_invoices').where({ account_id: ACCOUNT, customer_id: unconverted.id });
      expect(stored.map(r => r.customer_invoice_id), 'precondition: one row for the unconverted client').to.deep.equal([marked.customer_invoice_id]);
      expect(stored[0].notes, 'precondition: marked absorbed').to.equal(MARKER);
      expect(Number(stored[0].remaining_balance_on_invoice), 'precondition: the chain still shows $200 remaining').to.equal(200);
      expect(await s.db('ar_derivations').where({ account_id: ACCOUNT, customer_id: unconverted.id }), 'precondition: the client has no derivation').to.have.lengthOf(0);
      const res = await s.get(`/accountsReceivable/aging${U}?limit=500`);
      const row = res.status === 200 ? res.body.arAging.customers.find(r => r.customer_id === healthy.id) : undefined;
      const phase1 = { status: res.status, healthyClientTotal: row ? money(row.total_outstanding) : 'absent' };

      expect({ phase1, phase2 }, `phase 1 AR aging route: ${JSON.stringify(res.body).slice(0, 400)}; phase 2 ${message}`)
         .to.deep.equal({ phase1: { status: 200, healthyClientTotal: 100 }, phase2: { engine: 200, audit: 200, ar: 200 } });
   });
});
