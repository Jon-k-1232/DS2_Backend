'use strict';
const assert = require('assert').strict;
const { buildStubDb } = require('../billingReview/_stubDb');
const entities = require('../../../src/endpoints/billingEntities/entities-service');

// Audit a3a-D8: credit from a check flagged as bounced blocks deactivation, but it can be neither
// transferred nor refunded (both answer 409). The refusal must send the admin to the bounced check.
const account = 1, entityId = 3;
const business = { account_id: account, billing_entity_id: entityId, name: 'Rentals LLC', invoice_prefix: 'RENT', active: true, is_default: false, version: 4 };
const lot = (credit_id, customer_id, amount, extra = {}) => ({ account_id: account, billing_entity_id: entityId, credit_id, customer_id, amount, kind: 'held_receipt', ...extra });
const receiptEvent = (receipt_id, kind) => ({ account_id: account, receipt_id, kind, event_id: 1, created_at: '2026-11-01T12:00:00Z' });

function fixture({ lots = [], events = [], receiptEvents = [], lookups = null } = {}) {
   const db = buildStubDb({
      'public.accounts': [{ account_id: account }],
      'public.billing_entities': [{ ...business, billing_entity_id: 1, name: 'Default', invoice_prefix: 'INV', is_default: true }, business],
      'public.customers': [{ account_id: account, customer_id: 2, display_name: 'Acme Co' }, { account_id: account, customer_id: 5, display_name: 'Beta Partners' }],
      'public.client_credit_lots': lots,
      'public.client_credit_events': events,
      'public.receipt_events': receiptEvents
   }, () => ({ rows: [] }));
   const transaction = db.transaction;
   db.transaction = cb => transaction(trx => {
      trx.fn = { now: () => '2026-11-28T12:00:00Z' };
      if (!lookups) return cb(trx);
      // Record how many receipt IDs each receipt_events lookup carries (one bind parameter each).
      const spy = table => {
         const builder = trx(table);
         if (table === 'public.receipt_events') { const whereIn = builder.whereIn; builder.whereIn = (column, list) => { lookups.push(list.length); return whereIn(column, list); }; }
         return builder;
      };
      return cb(Object.assign(spy, trx));
   });
   return db;
}
const deactivate = db => entities.update(db, { accountId: account, actorId: 7, entityId, body: { active: false, expectedVersion: 4, reason: 'Business closed' } });

describe('deactivating a business that holds credit from a bounced check', () => {
   it('tells the admin to resolve the bounced check, not to transfer or refund it', async () => {
      const db = fixture({ lots: [lot(11, 2, '350.00', { origin_receipt_id: '5' })], receiptEvents: [receiptEvent('5', 'exception_flagged')] });
      await assert.rejects(deactivate(db), err => {
         assert.equal(err.statusCode, 409);
         assert.equal(err.code, 'ENTITY_HOLDS_CLIENT_CREDIT');
         assert.match(err.message, /still holds \$350\.00 of client credit/);
         assert.match(err.message, /Acme Co \$350\.00 held credit from a check flagged as bounced/);
         assert.match(err.message, /resolve the bounced check first/i);
         assert.doesNotMatch(err.message, /Credit transfers/);
         assert.doesNotMatch(err.message, /refund it to the client/);
         return true;
      });
   });

   it('treats the credit as ordinary held credit once the exception is resolved', async () => {
      const db = fixture({ lots: [lot(11, 2, '350.00', { origin_receipt_id: '5' })],
         receiptEvents: [receiptEvent('5', 'exception_flagged'), receiptEvent('5', 'resolved_revision')] });
      await assert.rejects(deactivate(db), err => /Credit transfers/.test(err.message) && !/bounced/.test(err.message));
   });

   it('gives both kinds of guidance when flagged and unflagged credit are held together', async () => {
      const db = fixture({
         lots: [lot(11, 2, '100.00', { origin_receipt_id: '5' }), lot(12, 2, '20.00', { origin_receipt_id: '6' }), lot(13, 5, '25.00', { kind: 'statement_credit' })],
         receiptEvents: [receiptEvent('5', 'exception_flagged')]
      });
      await assert.rejects(deactivate(db), err => {
         assert.match(err.message, /still holds \$145\.00 of client credit/);
         assert.match(err.message, /Acme Co \$20\.00 held receipt credit and \$100\.00 held credit from a check flagged as bounced/);
         assert.match(err.message, /resolve the bounced check first/i);
         assert.match(err.message, /Credit transfers/);
         assert.match(err.message, /refund issued statement credit/);
         return true;
      });
   });

   it('looks up flags only for receipts whose credit is not used up, in bounded batches', async () => {
      const lots = [], events = [];
      // 2,500 lots that still hold credit, 3,000 fully refunded lots, and a statement credit: none of the last two need a flag lookup.
      for (let i = 1; i <= 2500; i++) lots.push(lot(i, 2, '10.00', { origin_receipt_id: String(i) }));
      for (let i = 2501; i <= 5500; i++) { lots.push(lot(i, 2, '10.00', { origin_receipt_id: String(i) })); events.push({ account_id: account, billing_entity_id: entityId, credit_id: i, amount: '10.00', direction: -1, kind: 'refund' }); }
      lots.push(lot(6000, 2, '5.00', { kind: 'statement_credit', origin_receipt_id: '9' }));
      const lookups = [];
      const db = fixture({ lots, events, receiptEvents: [receiptEvent('2', 'exception_flagged')], lookups });
      // Called inside a transaction, as the deactivation path does, so the lookup spy sees every batch.
      assert.deepEqual(await db.transaction(trx => entities.heldClientCredit(trx, account, entityId)),
         [{ customerId: 2, heldReceiptCents: 2499 * 1000, statementCreditCents: 500, flaggedReceiptCents: 1000, name: 'Acme Co' }]);
      assert.deepEqual(lookups, [1000, 1000, 500]);
   });

   it('does not look up any receipt when every lot is used up, and lets the business be deactivated', async () => {
      const lookups = [];
      const db = fixture({ lots: [lot(11, 2, '40.00', { origin_receipt_id: '5' })], events: [{ account_id: account, billing_entity_id: entityId, credit_id: 11, amount: '40.00', direction: -1, kind: 'refund' }], receiptEvents: [receiptEvent('5', 'exception_flagged')], lookups });
      assert.deepEqual(await db.transaction(trx => entities.heldClientCredit(trx, account, entityId)), []);
      assert.deepEqual(lookups, []);
      assert.equal((await deactivate(db)).entity.active, false);
   });

   it('reports flagged credit separately through heldClientCredit', async () => {
      const db = fixture({ lots: [lot(11, 2, '50.00', { origin_receipt_id: '5' }), lot(12, 2, '5.00')], receiptEvents: [receiptEvent('5', 'exception_flagged')] });
      assert.deepEqual(await entities.heldClientCredit(db, account, entityId),
         [{ customerId: 2, heldReceiptCents: 500, statementCreditCents: 0, flaggedReceiptCents: 5000, name: 'Acme Co' }]);
   });
});
