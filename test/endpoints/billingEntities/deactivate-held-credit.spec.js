'use strict';
const assert = require('assert').strict;
const { buildStubDb } = require('../billingReview/_stubDb');
const entities = require('../../../src/endpoints/billingEntities/entities-service');

// Deactivating a business must not strand client credit: an inactive business
// cannot be the source of a credit transfer (receipts-service write requires an
// active entity), so the credit could never be moved or used again.
const account = 1, entityId = 3;
const business = { account_id: account, billing_entity_id: entityId, name: 'Rentals LLC', invoice_prefix: 'RENT', active: true, is_default: false, version: 4 };
const lot = (credit_id, customer_id, amount, extra = {}) => ({ account_id: account, billing_entity_id: entityId, credit_id, customer_id, amount, kind: 'held_receipt', ...extra });
const event = (credit_id, amount, direction, extra = {}) => ({ account_id: account, billing_entity_id: entityId, credit_id, amount, direction, kind: 'application', ...extra });

function fixture({ lots = [], events = [] } = {}) {
   // hasOpenBalance (billed chains and retainers) is raw SQL; this fixture has
   // neither, so both of its reads return no rows.
   const db = buildStubDb({
      'public.accounts': [{ account_id: account }],
      'public.billing_entities': [{ ...business, billing_entity_id: 1, name: 'Default', invoice_prefix: 'INV', is_default: true }, business],
      'public.customers': [{ account_id: account, customer_id: 2, display_name: 'Acme Co' }, { account_id: account, customer_id: 5, display_name: 'Beta Partners' }],
      'public.client_credit_lots': lots,
      'public.client_credit_events': events
   }, () => ({ rows: [] }));
   const transaction = db.transaction;
   db.transaction = cb => transaction(trx => { trx.fn = { now: () => '2026-11-28T12:00:00Z' }; return cb(trx); });
   return db;
}
const deactivate = db => entities.update(db, { accountId: account, actorId: 7, entityId, body: { active: false, expectedVersion: 4, reason: 'Business closed' } });
const stored = db => db._store['public.billing_entities'].find(e => e.billing_entity_id === entityId);

describe('deactivating a business that holds client credit', () => {
   it('refuses and lists each client, the amount, and how to clear it', async () => {
      const db = fixture({
         lots: [lot(11, 2, '50.00'), lot(12, 2, '5.00'), lot(13, 5, '25.00', { kind: 'statement_credit' })],
         events: [event(11, '10.00', -1), event(12, '5.00', -1)]
      });
      await assert.rejects(deactivate(db), err => {
         assert.equal(err.statusCode, 409);
         assert.equal(err.code, 'ENTITY_HOLDS_CLIENT_CREDIT');
         assert.match(err.message, /still holds \$65\.00 of client credit/);
         assert.match(err.message, /Acme Co \$40\.00 held receipt credit/);
         assert.match(err.message, /Beta Partners \$25\.00 issued statement credit/);
         assert.match(err.message, /Credit transfers/);
         assert.match(err.message, /refund it to the client/);
         assert.match(err.message, /refund issued statement credit or correct the invoice/);
         return true;
      });
      assert.equal(stored(db).active, true);
      assert.equal(stored(db).version, 4);
   });

   it('names only the steps that apply', async () => {
      await assert.rejects(deactivate(fixture({ lots: [lot(11, 2, '12.34')] })), err =>
         /Acme Co \$12\.34 held receipt credit/.test(err.message) && /Credit transfers/.test(err.message) && !/statement credit/.test(err.message));
   });

   it('counts a reversed application back into the available credit', async () => {
      const db = fixture({ lots: [lot(11, 2, '30.00')], events: [event(11, '30.00', -1, { event_id: 1 }), event(11, '30.00', 1, { kind: 'reversal', reversal_of: 1 })] });
      await assert.rejects(deactivate(db), /Acme Co \$30\.00 held receipt credit/);
   });

   it('deactivates once credit is used, transferred, refunded or cancelled, ignoring other businesses and accounts', async () => {
      const db = fixture({
         lots: [lot(11, 2, '50.00'), lot(12, 5, '20.00'), lot(14, 2, '70.00', { billing_entity_id: 9 }), lot(15, 2, '80.00', { account_id: 4 })],
         events: [event(11, '40.00', -1, { kind: 'transfer' }), event(11, '10.00', -1, { kind: 'refund' }), event(12, '20.00', -1, { kind: 'receipt_cancelled' })]
      });
      const { entity } = await deactivate(db);
      assert.equal(entity.active, false);
      assert.equal(stored(db).version, 5);
   });

   it('reports available credit per client through heldClientCredit', async () => {
      const db = fixture({ lots: [lot(11, 2, '50.00'), lot(13, 5, '25.00', { kind: 'statement_credit' })], events: [event(11, '0.01', -1)] });
      assert.deepEqual(await entities.heldClientCredit(db, account, entityId), [
         { customerId: 2, heldReceiptCents: 4999, statementCreditCents: 0, name: 'Acme Co' },
         { customerId: 5, heldReceiptCents: 0, statementCreditCents: 2500, name: 'Beta Partners' }
      ]);
   });
});
