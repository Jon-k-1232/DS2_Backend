'use strict';
const assert = require('assert').strict;
const dayjs = require('dayjs');
const { buildStubDb } = require('../billingReview/_stubDb');
const { refundable, refundableCents, refundableOn } = require('../../../src/endpoints/corrections/corrections-service');
const ledger = require('../../../src/endpoints/payments/receipt-ledger');
const { billingDateToday } = require('../../../src/endpoints/invoice/billingDate');

// Audit a3a-D1: a refund of issued statement credit may only move a NEGATIVE billed balance toward zero
// (docs/invoicing/accounts-receivable.md). Held receipt credit is not part of the billed balance.
const statementCredit = availableCents => ({ kind: 'statement_credit', availableCents });
const heldReceipt = availableCents => ({ kind: 'held_receipt', availableCents });
const today = billingDateToday();
const yesterday = dayjs(today).subtract(1, 'day').format('YYYY-MM-DD');

describe('refundable amount of a client credit', () => {
   it('is zero when the client still owes net (INV1 paid, INV2 $50 open, $30 memo credit => owes $20)', () => {
      assert.equal(refundableCents({ billedCents: 2000 }, statementCredit(3000)), 0);
   });
   it('is zero when the billed balance is exactly zero', () => {
      assert.equal(refundableCents({ billedCents: 0 }, statementCredit(3000)), 0);
   });
   it('is capped at the negative billed balance, and never above the lot', () => {
      assert.equal(refundableCents({ billedCents: -1000 }, statementCredit(3000)), 1000);
      assert.equal(refundableCents({ billedCents: -3000 }, statementCredit(3000)), 3000);
      assert.equal(refundableCents({ billedCents: -5000 }, statementCredit(3000)), 3000);
   });
   it('leaves held receipt credit uncapped, whatever the billed balance', () => {
      assert.equal(refundableCents({ billedCents: 2000 }, heldReceipt(3500)), 3500);
      assert.equal(refundableCents({ billedCents: -2000 }, heldReceipt(3500)), 3500);
   });
   it('is zero for credit from a check flagged as bounced, of either kind', () => {
      assert.equal(refundableCents({ billedCents: 2000 }, { ...heldReceipt(3500), receiptBlocked: true }), 0);
      assert.equal(refundableCents({ billedCents: -9000 }, { ...statementCredit(3000), receiptBlocked: true }), 0);
   });
});

describe('refundable amount on a backdated refund', () => {
   const original = ledger.read;
   afterEach(() => { ledger.read = original; });
   // Yesterday the client owed $20 (billed +2000); a later $50 payment left -3000 today.
   const states = { yesterday: { billedCents: 2000, credits: [{ credit_id: 11, ...statementCredit(3000) }] }, today: { billedCents: -3000, credits: [{ credit_id: 11, ...statementCredit(3000) }] } };
   const scope = { accountId: 1, customerId: 2, entityId: 3 };
   const lot = { credit_id: 11, ...statementCredit(3000) };

   it('also honours the billed balance on the refund date, not only today', async () => {
      const asked = [];
      ledger.read = async (trx, s, options = {}) => { asked.push(options.asOf); return states.yesterday; };
      assert.equal(await refundableOn({}, scope, states.today, lot, yesterday), 0);
      assert.deepEqual(asked, [yesterday]);
   });
   it('does not read history for a refund dated today, and keeps the later of the two limits', async () => {
      ledger.read = async () => { throw new Error('no history read expected'); };
      assert.equal(await refundableOn({}, scope, states.today, lot, today), 3000);
      assert.equal(await refundableOn({}, scope, states.today, lot, null), 3000);
      ledger.read = async () => ({ billedCents: -1000, credits: [{ credit_id: 11, ...statementCredit(3000) }] });
      assert.equal(await refundableOn({}, scope, states.today, lot, yesterday), 1000);
   });
   it('is zero when the credit did not exist yet on the refund date', async () => {
      ledger.read = async () => ({ billedCents: -5000, credits: [] });
      assert.equal(await refundableOn({}, scope, states.today, lot, yesterday), 0);
   });
   it('caps held credit at the intervening low balance even after the draw was reversed', async () => {
      const from = dayjs(today).subtract(3, 'day').format('YYYY-MM-DD');
      const base = { account_id: 1, customer_id: 2, billing_entity_id: 3, credit_id: 12, created_at: today };
      const db = buildStubDb({ client_credit_events: [
         { ...base, effective_date: yesterday, amount: '25.00', direction: -1 },
         { ...base, effective_date: today, amount: '25.00', direction: 1 },
         { ...base, credit_id: 22, effective_date: today, amount: '99.00', direction: 1 }
      ] });
      const held = { credit_id: 12, effective_date: from, ...heldReceipt(3500) };
      const state = { asOf: today, recordedThrough: today };
      assert.equal(await refundableOn(db, scope, state, held, from), 1000);
      assert.equal(await refundableOn(db, scope, state, held, yesterday), 1000);
      assert.equal(await refundableOn(db, scope, state, held, today), 3500);
      assert.equal(await refundableOn(db, scope, state, held, '2020-01-01'), 0);
   });
});

describe('GET /credits/:creditId/refundable preview', () => {
   const original = ledger.read;
   afterEach(() => { ledger.read = original; });
   const db = () => buildStubDb({ client_credit_lots: [{ account_id: 1, credit_id: 11, customer_id: 2, billing_entity_id: 3 }] }, () => ({ rows: [] }));
   const preview = query => refundable(db(), { accountId: 1, creditId: '11', query });

   it('keeps the held balance visible but offers none of it for refund when the check is flagged', async () => {
      ledger.read = async () => ({ billedCents: 0, ledgerFingerprint: 'f', credits: [{ credit_id: 11, ...heldReceipt(35000), receiptBlocked: true }] });
      const result = await preview({});
      assert.equal(result.credit.availableCents, 35000);
      assert.equal(result.refundableCents, 0);
   });
   it('reports the cap of the selected date when a later payment made today look refundable', async () => {
      ledger.read = async (trx, scope, options = {}) => options.asOf
         ? { billedCents: 2000, credits: [{ credit_id: 11, ...statementCredit(3000) }] }
         : { billedCents: -3000, ledgerFingerprint: 'f', credits: [{ credit_id: 11, ...statementCredit(3000) }] };
      assert.equal((await preview({})).refundableCents, 3000);
      assert.equal((await preview({ date: today })).refundableCents, 3000);
      assert.equal((await preview({ date: yesterday })).refundableCents, 0);
      assert.equal((await preview({ date: yesterday })).credit.availableCents, 3000);
   });
   it('refuses a malformed or future preview date with 400', async () => {
      ledger.read = async () => ({ billedCents: 0, credits: [] });
      await assert.rejects(preview({ date: 'tomorrow' }), { statusCode: 400 });
      await assert.rejects(preview({ date: dayjs(today).add(1, 'day').format('YYYY-MM-DD') }), { statusCode: 400 });
   });
});
