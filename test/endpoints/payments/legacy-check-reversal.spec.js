const assert = require('assert').strict;
const { mock } = require('node:test');
const { buildStubDb } = require('../billingReview/_stubDb');
const ctx = require('../../../src/endpoints/billingEntities/entity-context');
const { createPaymentCore, updatePaymentCore, deletePaymentCore, reversePayment, getCurrentChainTargets } = require('../../../src/endpoints/payments/payment-logic');
const legacy = require('../../../src/endpoints/payments/legacy-obligations');
const ledger = require('../../../src/endpoints/payments/receipt-ledger');
const { sync } = require('../../../src/endpoints/payments/compatibility-subledger');
const finalize = require('../../../src/endpoints/payments/receipt-finalize');

const scope = { accountId: 1, customerId: 2, entityId: 3 };
const base = ledger.base(scope);
const original = { ...base, payment_id: 7, payment_amount: '-25.16', customer_invoice_id: 10, form_of_payment: 'Check' };
const issued = { ...base, customer_invoice_id: 10, parent_invoice_id: null, total_charges: '25.16', invoice_date: '2026-08-01', due_date: '2026-08-31' };
const carrier = { ...issued, customer_invoice_id: 11, invoice_number: 'INV-11', total_charges: 0, invoice_date: '2026-10-01', remaining_balance_on_invoice: '0.00' };
const recorded = '2026-10-02T18:00:00Z';
const evening = '2026-11-02T05:30:00Z'; // November 1, 10:30 pm in Phoenix
const opening = { ...base, created_at: recorded, as_of: '2026-10-02', manifest: {
   ...legacy.derive([issued, carrier], 0, { asOf: '2026-10-02', payments: [original] }), paymentSources: [original]
} };

function fixture(tables = {}) {
   const stub = buildStubDb({
      customers: [base], customer_payments: [original], customer_invoices: [issued, carrier],
      payment_receipts: [{ ...base, source_kind: 'legacy_derived', source_key: 'legacy-payment/7' }],
      ar_derivations: [opening], client_credit_events: [], ar_applications: [], ar_obligations: [], ar_obligation_carriers: [], ...tables
   }, (sql, bindings) => {
      if (sql.includes('AS cutoff')) return { rows: [{ cutoff: new Date(Date.now() + 60000).toISOString() }] };
      if (sql.includes('ds2_locked_invoice') && bindings[0] === 'customer_invoices') return { rows: [{ number: 'INV-11' }] };
   });
   const store = stub._store;
   function db(table) {
      const q = stub(table);
      if (table === 'customer_invoices') {
         const andWhere = q.andWhere;
         // All statement roots in this fixture have a null parent.
         q.andWhere = (predicate, ...args) => typeof predicate === 'function'
            ? q.whereNull('parent_invoice_id') : andWhere(predicate, ...args);
      }
      // Both subqueries exclude an entry once a reversal points at its id.
      if (table === 'ar_applications as r' || table === 'client_credit_events as c') q.whereRaw = () => q;
      if (table === 'ar_applications' || table === 'ar_applications as a') q.whereNotExists = () => {
         for (const row of store.ar_applications.filter(a => a.reversal_of)) q.whereNot('application_id', row.reversal_of);
         return q;
      };
      if (table === 'client_credit_events as e') q.whereNotExists = () => {
         for (const event of store.client_credit_events.filter(e => e.reversal_of)) q.whereNot('event_id', event.reversal_of);
         return q;
      };
      if (table === 'payment_receipts') {
         const insert = q.insert;
         q.insert = row => ({ onConflict: () => ({ ignore: () => insert(row) }) });
      }
      const key = { ar_obligations: 'obligation_id', ar_applications: 'application_id', ar_obligation_carriers: 'carrier_id', client_credit_events: 'event_id', client_credit_lots: 'credit_id', customer_payments: 'payment_id', customer_writeoffs: 'writeoff_id' }[table];
      if (key) {
         const insert = q.insert;
         const defaults = table === 'ar_applications' ? { direction: 1 } : {};
         q.insert = row => insert({ ...base, ...defaults, created_at: new Date().toISOString(), [key]: 100 + (store[table]?.length || 0), ...row });
      }
      return q;
   }
   // Top-level knex writes, database defaults and the correlated predicates
   // above are the only additions to the shared in-memory query builder.
   db.insert = row => ({ into: table => db(table).insert(row) });
   db.delete = () => ({ from: table => {
      const q = db(table);
      q.returning = async () => {
         const rows = await q;
         await q.del();
         return rows;
      };
      return q;
   } });
   db.update = patch => ({ into: table => {
      const q = db(table);
      q.returning = () => q.update(patch).returning('*');
      return q;
   } });
   return Object.assign(db, { client: {}, isTransaction: true, select: stub.select, raw: stub.raw });
}

const reverse = db => ctx.run(scope.entityId, () => reversePayment(db, { accountId: 1, userId: 4, paymentId: 7, reason: 'NSF' }));

const debt = (id, invoiceId, amount) => ({ ...base, obligation_id: id, original_invoice_id: invoiceId,
   source_kind: 'issued_charges', source_key: `issue/${invoiceId}`, amount, obligation_date: issued.invoice_date,
   effective_date: issued.invoice_date, created_at: recorded });
const receiptFields = { ...base, customer_invoice_id: 11, payment_date: '2026-10-30', payment_amount: -40,
   form_of_payment: 'Check', created_by_user_id: 4 };

async function assertBalances(db, expected) {
   const targets = await getCurrentChainTargets(db, 1, 2);
   assert.deepEqual(Object.fromEntries(targets.map(t => [t.parent.customer_invoice_id, t.remaining])), expected);
   const state = await ledger.read(db, scope);
   assert.equal(state.billedCents, Math.round(Object.values(expected).reduce((sum, n) => sum + n, 0) * 100));
   return state;
}

describe('legacy check reversal and same-evening reconciliation', () => {
   beforeEach(() => mock.timers.enable({ apis: ['Date'], now: Date.parse(evening) }));
   afterEach(() => mock.timers.reset());

   it('refuses amount and date changes after a $40 check bounces on a $100 invoice', async () => {
      const db = fixture({ customer_invoices: [{ ...carrier, remaining_balance_on_invoice: 100 }],
         customer_payments: [], ar_obligations: [debt(1, 11, '100.00')] });
      const { payment } = await ctx.run(3, () => createPaymentCore(db, { paymentFields: receiptFields }));
      await ctx.run(3, () => reversePayment(db, { accountId: 1, userId: 4, paymentId: payment.payment_id, reason: 'NSF' }));
      for (const patch of [{ payment_date: '2026-10-31' }, { payment_amount: -41 }]) {
         await assert.rejects(ctx.run(3, () => updatePaymentCore(db, { accountId: 1,
            paymentFields: { ...payment, ...patch } })), /has been reversed/);
      }
      const saved = await db('customer_payments').where({ payment_id: payment.payment_id }).first();
      assert.equal(saved.payment_date, receiptFields.payment_date);
      const state = await assertBalances(db, { 11: 100 });
      assert.deepEqual(state.applications.map(a => a.direction), [1, -1]);
   });

   for (const evidence of ['paymentSources', 'exactReductions']) it(`protects an opening payment identified by ${evidence} from balance edits and deletion`, async () => {
      const snapshot = { ...carrier, customer_invoice_id: 12, parent_invoice_id: 11,
         remaining_balance_on_invoice: 60, created_at: '2026-10-01T18:00:00Z' };
      const payment = { ...receiptFields, payment_id: 7, customer_invoice_id: 12, payment_date: '2026-10-01', created_at: snapshot.created_at };
      const manifest = evidence === 'paymentSources' ? { paymentSources: [payment] } :
         { exactReductions: [{ paymentId: 7, invoiceId: 11, amountCents: 4000 }] };
      const db = fixture({ customer_invoices: [{ ...carrier, remaining_balance_on_invoice: 60 }, snapshot],
         customer_payments: [payment], ar_obligations: [debt(1, 11, '60.00')],
         ar_derivations: [{ ...opening, manifest }] });
      const edit = patch => ctx.run(3, () => updatePaymentCore(db, { accountId: 1, paymentFields: { ...payment, ...patch } }));
      const refusal = { statusCode: 409, message: /Reconcile the opening/ };
      await assert.rejects(edit({ payment_date: '2026-10-03' }), refusal);
      await assert.rejects(edit({ payment_amount: -41 }), refusal);
      await assert.rejects(ctx.run(3, () => deletePaymentCore(db, { accountId: 1, paymentId: 7 })), refusal);
      const [saved] = await db('customer_payments');
      assert.equal(saved.payment_date, payment.payment_date);
      assert.equal(Number(saved.payment_amount), -40);
      await edit({ note: 'Received at the office' });
      assert.equal((await db('customer_payments').first()).note, 'Received at the office');
      const state = await assertBalances(db, { 11: 60 });
      assert.equal(state.obligations[0].openCents, 6000);
      assert.equal(state.applications.length, 0);
   });

   it('reapplies the original $40 when a pre-conversion NSF is deleted', async () => {
      const charge = { ...issued, total_charges: 100, remaining_balance_on_invoice: 100 };
      const paid = { ...charge, customer_invoice_id: 12, parent_invoice_id: 10, remaining_balance_on_invoice: 60, created_at: '2026-09-01T18:00:00Z' };
      const parent = { ...carrier, beginning_balance: 60, remaining_balance_on_invoice: 60 };
      const bounced = { ...parent, customer_invoice_id: 13, parent_invoice_id: 11, remaining_balance_on_invoice: 100, created_at: '2026-10-02T12:00:00Z' };
      const payment = { ...receiptFields, payment_id: 7, customer_invoice_id: 12, payment_date: '2026-09-01',
         created_at: paid.created_at, note: '[reversed 2026-10-02: NSF]' };
      const reversal = { ...payment, payment_id: 8, customer_invoice_id: 13, payment_date: '2026-10-02',
         created_at: bounced.created_at, payment_amount: 40, form_of_payment: 'Reversal', note: '[reversal of payment #7] NSF' };
      const sources = [charge, paid, parent, bounced], paymentSources = [payment, reversal];
      const db = fixture({ customer_invoices: sources, customer_payments: paymentSources,
         ar_derivations: [{ ...opening, manifest: { ...legacy.derive(sources, 10000, { asOf: opening.as_of, payments: paymentSources }), paymentSources } }],
         ar_obligations: [{ ...debt(1, 10, '100.00'), source_kind: 'legacy_reconstructed', source_key: 'legacy/2/3/0' }] });
      await assertBalances(db, { 11: 100 });
      await ctx.run(3, () => deletePaymentCore(db, { accountId: 1, paymentId: 8, allowReversal: true }));
      const state = await assertBalances(db, { 11: 60 });
      assert.deepEqual(state.applications.map(a => [a.compatibility_payment_id, a.carrying_invoice_id, a.amount, a.effective_date]),
         [[7, 11, '40.00', reversal.payment_date]]);
      assert.deepEqual((await db('customer_payments')).map(p => p.payment_id), [7]);
   });

   it('allows deletion of an unbilled opening-listed payment without changing invoice or AR', async () => {
      const payment = { ...receiptFields, payment_id: 7, customer_invoice_id: null, payment_date: opening.as_of };
      const db = fixture({ customer_payments: [payment], customer_invoices: [{ ...carrier, remaining_balance_on_invoice: 100 }],
         ar_derivations: [{ ...opening, manifest: { paymentSources: [payment] } }], ar_obligations: [debt(1, 11, '100.00')] });
      await ctx.run(3, () => deletePaymentCore(db, { accountId: 1, paymentId: 7 }));
      assert.equal((await db('customer_payments')).length, 0);
      assert.equal((await assertBalances(db, { 11: 100 })).applications.length, 0);
   });

   it('reopens the replacement obligation when its rebill credit came from a bounced check', async () => {
      const rebillDate = '2026-10-20';
      const old = { ...issued, invoice_number: 'INV-10', notes: '[absorbed_by:INV-11@2026-10-20]' };
      const paid = { ...base, obligation_id: 1, application_id: 2, compatibility_payment_id: 7,
         source_kind: 'legacy_payment', direction: 1, amount: '100.00', carrying_invoice_id: 10,
         effective_date: '2026-10-03', created_at: '2026-10-03T18:00:00Z' };
      const db = fixture({ customer_invoices: [old, { ...carrier, invoice_date: rebillDate }],
         ar_derivations: [{ ...opening, manifest: { paymentSources: [], sources: [old] } }],
         customer_payments: [{ ...original, payment_amount: '-100.00', payment_date: paid.effective_date }],
         ar_obligations: [debt(1, 10, '100.00'), debt(2, 11, '100.00')], ar_applications: [paid] });
      const { release } = require('../../../src/endpoints/corrections/void-rebill');
      const lot = await release(db, scope, paid, { date: rebillDate, why: 'Correct charges' }, 4, 8);
      await ledger.application(db, scope, { obligation: debt(1, 10, '100.00'), amountCents: 10000,
         date: rebillDate, sourceKind: 'invoice_void', compatibility: false });
      await ledger.consumeCredit(db, scope, lot, debt(2, 11, '100.00'), 10000,
         { date: rebillDate, actorId: 4, reason: 'Pay replacement', compatibility: false });
      await assertBalances(db, { 11: 0 });
      await reverse(db);
      const state = await assertBalances(db, { 11: 100 });
      assert.deepEqual(state.obligations.map(o => o.openCents), [0, 10000]);
      assert.equal(state.credits[0].availableCents, 0);
   });

   for (const ambiguous of [false, true]) it(ambiguous ? 'refuses a receipt with two possible absorbers' :
      'posts a receipt to the smaller same-day statement that absorbed its obligation', async () => {
      const old = { ...issued, invoice_number: 'INV-10', notes: '[absorbed_by:INV-11@2026-10-01]' +
         (ambiguous ? '[absorbed_by:INV-12@2026-10-01]' : '') };
      const other = { ...carrier, customer_invoice_id: 12, invoice_number: 'INV-12', remaining_balance_on_invoice: 90 };
      const db = fixture({ customer_invoices: [old, { ...carrier, remaining_balance_on_invoice: 50 }, other],
         ar_obligations: [debt(1, 10, '50.00'), debt(2, 12, '90.00')] });
      const [obligation] = (await ledger.read(db, scope)).obligations;
      const post = ledger.application(db, scope, { obligation, amountCents: 3000, date: '2026-10-31', actorId: 4, receiptId: 9 });
      if (ambiguous) await assert.rejects(post, { statusCode: 409, message: /absorption history/ });
      else assert.equal((await post).carrying_invoice_id, 11);
      const state = await assertBalances(db, { 11: ambiguous ? 50 : 20, 12: 90 });
      assert.deepEqual(state.obligations.map(o => o.openCents), [ambiguous ? 5000 : 2000, 9000]);
   });

   it('keeps a write-off and its edits on the selected independent statement', async () => {
      const { createWriteOffCore, updateWriteOffCore } = require('../../../src/endpoints/writeOffs/writeOffs-logic');
      const other = { ...carrier, customer_invoice_id: 12, invoice_number: 'INV-12', remaining_balance_on_invoice: 90 };
      const db = fixture({ customer_invoices: [{ ...carrier, remaining_balance_on_invoice: 50 }, other],
         ar_obligations: [debt(1, 11, '50.00'), debt(2, 12, '90.00')] });
      const { writeOff } = await ctx.run(3, () => createWriteOffCore(db, { accountId: 1, writeOffFields: {
         ...base, customer_invoice_id: 12, writeoff_amount: -30, writeoff_date: '2026-10-31', writeoff_reason: 'Courtesy' } }));
      assert.deepEqual((await assertBalances(db, { 11: 50, 12: 60 })).obligations.map(o => o.openCents), [5000, 6000]);
      await ctx.run(3, () => updateWriteOffCore(db, { accountId: 1, writeOffFields: { ...writeOff, writeoff_amount: -40 } }));
      const state = await assertBalances(db, { 11: 50, 12: 50 });
      assert.deepEqual(state.obligations.map(o => o.openCents), [5000, 5000]);
      assert.deepEqual(state.applications.map(a => a.obligation_id), [2, 2, 2]);
   });

   it('preserves the invoice and AR when editing or deleting a write-off included at conversion', async () => {
      const { createWriteOffCore, updateWriteOffCore, deleteWriteOffCore } = require('../../../src/endpoints/writeOffs/writeOffs-logic');
      const db = fixture({ ar_derivations: [], customer_payments: [], customer_invoices: [
         { ...carrier, total_charges: 100, remaining_balance_on_invoice: 100 }
      ] });
      const { writeOff } = await ctx.run(3, () => createWriteOffCore(db, { accountId: 1, writeOffFields: {
         ...base, customer_invoice_id: 11, writeoff_amount: -40, writeoff_date: '2026-10-30', writeoff_reason: 'Courtesy'
      } }));
      await legacy.ensure(db, scope);

      const edit = patch => ctx.run(3, () => updateWriteOffCore(db, { accountId: 1, writeOffFields: { ...writeOff, ...patch } }));
      const check = async () => {
         const state = await assertBalances(db, { 11: 60 });
         assert.deepEqual(state.obligations.map(o => o.openCents), [6000]);
         assert.equal(state.applications.length, 0);
      };
      await edit({ note: 'Approved courtesy adjustment' });
      assert.equal((await db('customer_writeoffs').first()).note, 'Approved courtesy adjustment');
      await check();
      const refusal = { statusCode: 409, message: /write-off is part of the conversion opening/ };
      for (const patch of [{ writeoff_amount: -45 }, { writeoff_date: '2026-10-31' }]) {
         await assert.rejects(edit(patch), refusal);
         await check();
      }
      await assert.rejects(ctx.run(3, () => deleteWriteOffCore(db, { accountId: 1, writeoffId: writeOff.writeoff_id })), refusal);
      const saved = await db('customer_writeoffs').where({ writeoff_id: writeOff.writeoff_id }).first();
      assert.equal(saved.writeoff_date, writeOff.writeoff_date);
      assert.equal(Number(saved.writeoff_amount), -40);
      await check();
   });

   it('applies pending payments separately on their own effective dates with their source IDs', async () => {
      const parent = { ...carrier, invoice_date: '2026-10-12', remaining_balance_on_invoice: 30 };
      const records = [{ payment_id: 9, payment_amount: -30, payment_date: '2026-10-22' },
         { payment_id: 8, payment_amount: -40, payment_date: '2026-10-10' }];
      const db = fixture({ customer_invoices: [parent], customer_payments: records });
      await finalize.append(db, scope, parent, { transactions: { transactionsTotal: 100 }, writeOffs: { writeOffTotal: 0 },
         payments: { paymentTotal: -70, paymentRecords: records } }, 4);
      const state = await assertBalances(db, { 11: 30 });
      assert.deepEqual(state.applications.map(a => [a.compatibility_payment_id, a.effective_date, a.amount]),
         [[8, '2026-10-12', '40.00'], [9, '2026-10-22', '30.00']]);
      assert.equal((await ledger.read(db, scope, { asOf: '2026-10-21' })).billedCents, 6000);
   });

   it('removes only the bounced pending check’s share of the debt payments and surplus credit', async () => {
      const parent = { ...carrier, invoice_date: '2026-10-12', remaining_balance_on_invoice: -30 };
      const records = [{ ...receiptFields, payment_id: 8, payment_amount: -40, payment_date: '2026-10-12', customer_invoice_id: null },
         { ...receiptFields, payment_id: 9, payment_amount: -90, payment_date: '2026-10-22', customer_invoice_id: null }];
      const db = fixture({ customer_invoices: [parent], customer_payments: records.map(p => ({ ...p, customer_invoice_id: 11 })) });
      await finalize.append(db, scope, parent, { transactions: { transactionsTotal: 100 }, writeOffs: { writeOffTotal: 0 },
         payments: { paymentTotal: -130, paymentRecords: records } }, 4);
      const before = await assertBalances(db, { 11: -30 });
      assert.equal(before.credits[0].availableCents, 3000);
      assert.equal(before.credits[0].effective_date, '2026-10-22');
      await ctx.run(3, () => reversePayment(db, { accountId: 1, userId: 4, paymentId: 9, reason: 'NSF' }));
      const after = await assertBalances(db, { 11: 60 });
      assert.equal(after.obligations[0].openCents, 6000);
      assert.equal(after.credits[0].availableCents, 0);
   });

   for (const [secondDate, message] of [
      ['2026-10-22', /Client #2.*different effective dates.*No statements in this batch were finalized/],
      ['2026-11-02', /Client #2.*payment #9.*2026-11-02.*No statements in this batch were finalized/]
   ]) it(`rolls back issuance and identifies the client when the pending payment on ${secondDate} cannot be posted`, async () => {
      const db = buildStubDb({ ar_derivations: [opening], ar_obligations: [debt(1, 11, '20.00')],
         customer_invoices: [{ ...carrier, remaining_balance_on_invoice: 20 }] },
      sql => sql.includes('AS cutoff') ? { rows: [{ cutoff: evening }] } : undefined);
      const records = [{ payment_id: 8, payment_amount: -30, payment_date: '2026-10-12' },
         { payment_id: 9, payment_amount: -15, payment_date: secondDate }];
      await assert.rejects(db.transaction(async trx => {
         const [parent] = await trx('customer_invoices').insert({ ...carrier, customer_invoice_id: 12,
            invoice_date: '2026-10-12', remaining_balance_on_invoice: -25 }).returning('*');
         await finalize.append(trx, scope, parent, { transactions: { transactionsTotal: 0 }, writeOffs: { writeOffTotal: 0 },
            payments: { paymentTotal: -45, paymentRecords: records } }, 4);
      }), { statusCode: 409, message });
      assert.equal((await assertBalances(db, { 11: 20 })).applications.length, 0);
   });

   it('keeps a self-parent statement and breaks same-date ties by timestamp before id', async () => {
      const newer = { ...carrier, customer_invoice_id: 5, parent_invoice_id: 5, created_at: '2026-10-02' };
      const other = { ...carrier, created_at: '2026-10-01' };
      const child = { ...newer, customer_invoice_id: 20, created_at: '2026-10-01', remaining_balance_on_invoice: 50 };
      const db = fixture({ customer_invoices: [other, newer, child] });
      const targets = await require('../../../src/endpoints/payments/payment-logic').getCurrentChainTargets(db, 1, 2);
      assert.deepEqual(targets.map(t => [t.parent.customer_invoice_id, t.remaining]), [[5, 50], [11, 0]]);
   });

   it('posts and bounces a check on its selected same-day chain across two obligations', async () => {
      const other = { ...carrier, customer_invoice_id: 12, invoice_number: 'INV-12', remaining_balance_on_invoice: 90 };
      const debt = (id, root, amount) => ({ ...base, obligation_id: id, original_invoice_id: root,
         source_kind: 'charge', amount, effective_date: carrier.invoice_date, obligation_date: carrier.invoice_date, created_at: recorded });
      const db = fixture({ customer_payments: [], customer_invoices: [other, { ...carrier, remaining_balance_on_invoice: 30 }],
         ar_obligations: [debt(1, 10, 90), debt(2, 11, 10), debt(3, 11, 20)],
         ar_obligation_carriers: [{ ...base, carrier_id: 1, obligation_id: 1, invoice_id: 12, effective_date: carrier.invoice_date, created_at: recorded }]
      });
      const payment = await ctx.run(3, () => createPaymentCore(db, { paymentFields: {
         ...base, customer_invoice_id: 11, payment_date: '2026-11-01', payment_amount: -25, form_of_payment: 'Check', created_by_user_id: 4
      } }));
      const apps = await db('ar_applications');
      assert.deepEqual(apps.map(a => [a.obligation_id, a.amount]), [[2, '10.00'], [3, '15.00']]);
      const { reversal } = await ctx.run(3, () => reversePayment(db, { accountId: 1, userId: 4, paymentId: payment.payment.payment_id, reason: 'NSF' }));
      const snapshot = await db('customer_invoices').where({ customer_invoice_id: reversal.customer_invoice_id }).first();
      assert.equal(snapshot.parent_invoice_id, 11);
      assert.equal(snapshot.remaining_balance_on_invoice, 30);
      assert.deepEqual((await db('ar_applications').where({ direction: -1 })).map(a => a.reversal_of), apps.map(a => a.application_id));
   });

   it('allocates reconstructed opening debt through the selected root’s absorption history', async () => {
      const prior = { ...issued, invoice_number: 'INV-10', notes: '[absorbed_by:INV-11@2026-10-01]' };
      const unrelated = { ...carrier, customer_invoice_id: 12, invoice_number: 'INV-12', remaining_balance_on_invoice: 50 };
      const sources = [prior, { ...carrier, remaining_balance_on_invoice: 25 }, unrelated];
      const debt = id => ({ ...base, obligation_id: id, original_invoice_id: id, amount: '50.00',
         source_key: 'legacy/2/3/' + id, source_kind: 'legacy_reconstructed', effective_date: opening.as_of,
         obligation_date: issued.invoice_date, created_at: recorded });
      const db = fixture({ customer_invoices: sources, ar_derivations: [{ ...opening, manifest: { sources } }],
         ar_obligations: [debt(12), debt(10)] });
      await ctx.run(3, () => createPaymentCore(db, { paymentFields: {
         ...base, customer_invoice_id: 11, payment_date: '2026-11-01', payment_amount: -25, form_of_payment: 'Check'
      } }));
      const [app] = await db('ar_applications');
      assert.deepEqual([app.obligation_id, app.carrying_invoice_id], [10, 11]);
   });

   it('follows the recorded allocation to its current carrier after statement rollover', async () => {
      const larger = { ...carrier, customer_invoice_id: 12, invoice_number: 'INV-12', remaining_balance_on_invoice: 90 };
      const app = { ...base, application_id: 1, obligation_id: 6, compatibility_payment_id: 7, direction: 1,
         carrying_invoice_id: 10, amount: '25.16', effective_date: opening.as_of };
      const db = fixture({ customer_invoices: [issued, carrier, larger], ar_applications: [app],
         ar_obligation_carriers: [{ ...base, carrier_id: 1, obligation_id: 6, invoice_id: 11 }] });
      const { reversal } = await reverse(db);
      const child = await db('customer_invoices').where({ customer_invoice_id: reversal.customer_invoice_id }).first();
      assert.equal(child.parent_invoice_id, 11);
      assert.equal((await db('ar_applications').where({ direction: -1 }).first()).reversal_of, 1);
   });

   it('restores a pre-conversion check to the smaller statement that absorbed its invoice', async () => {
      const prior = { ...issued, invoice_number: 'INV-10', notes: '[absorbed_by:INV-11@2026-10-01]' };
      const larger = { ...carrier, customer_invoice_id: 12, invoice_number: 'INV-12', remaining_balance_on_invoice: 90 };
      const db = fixture({ customer_invoices: [prior, carrier, larger] });
      const { reversal } = await reverse(db);
      const child = await db('customer_invoices').where({ customer_invoice_id: reversal.customer_invoice_id }).first();
      assert.equal(child.parent_invoice_id, 11);
      assert.equal(child.remaining_balance_on_invoice, 25.16);
   });

   it('reopens a fully paid opening on the current statement and finalizes that evening', async () => {
      const db = fixture();
      const { reversal } = await reverse(db);
      const child = await db('customer_invoices').where({ customer_invoice_id: reversal.customer_invoice_id }).first();
      assert.equal(child.parent_invoice_id, carrier.customer_invoice_id);
      assert.equal(child.remaining_balance_on_invoice, 25.16);
      assert.equal(reversal.payment_date, '2026-11-01');
      assert.equal((await db('customer_payments').where({ payment_id: 7 }).first()).note, '[reversed 2026-11-01: NSF]');

      const before = await ledger.read(db, scope, { asOf: '2026-10-31' });
      assert.equal(before.billedCents, 0);
      const state = await ledger.read(db, scope);
      assert.equal(state.billedCents, 2516);
      assert.equal(state.obligations.length, 1);
      const [debt] = state.obligations;
      assert.equal(debt.original_invoice_id, issued.customer_invoice_id);
      assert.equal(debt.obligation_date, issued.invoice_date);
      assert.equal(debt.carrying_invoice_id, carrier.customer_invoice_id);
      assert.equal(debt.effective_date, reversal.payment_date);
      assert.deepEqual((await db('payment_receipts')).map(r => r.source_key), ['legacy-payment/7']);
      const result = await finalize.append(db, scope, { ...child, customer_invoice_id: 14, invoice_date: '2026-11-01' }, {
         transactions: { transactionsTotal: 0 }, payments: { paymentTotal: 0 }, writeOffs: { writeOffTotal: 0 }
      }, 4);
      assert.equal(result.afterBilled, '25.16');
   });

   it('dates a held prepayment label and its reconstructed receipt to the Phoenix deposit day', async () => {
      const db = fixture({ ar_derivations: [], customer_payments: [], customer_invoices: [], payment_receipts: [] });
      const { prepaymentRetainer } = await createPaymentCore(db, { holdAsPrepayment: true,
         paymentFields: { ...base, payment_amount: -20, payment_date: '2026-10-30', form_of_payment: 'Check' }
      });
      assert.equal(prepaymentRetainer.display_name, 'Prepayment 2026-11-01');
      await legacy.ensure(db, scope);
      const [receipt] = await db('payment_receipts');
      assert.equal(receipt.receipt_date, '2026-11-01');
   });

   it('deleting a legacy NSF offsets its exact and unknown-age debt and preserves other open debt', async () => {
      const other = { ...base, obligation_id: 1, source_key: 'legacy-payment-reversal/1010/legacy_reconstructed',
         source_kind: 'legacy_reconstructed', amount: '40.00', effective_date: opening.as_of,
         obligation_date: '2026-07-01', created_at: recorded };
      const db = fixture({
         customer_invoices: [issued, { ...carrier, remaining_balance_on_invoice: other.amount }],
         ar_derivations: [{ ...opening, manifest: { ...opening.manifest,
            exactReductions: [{ paymentId: 7, invoiceId: 10, amountCents: 1000 }]
         } }], ar_obligations: [other]
      });
      const before = await ledger.read(db, scope);
      const { reversal } = await reverse(db);
      const state = await ledger.read(db, scope);
      const reopened = state.obligations.filter(o => o.obligation_id !== other.obligation_id);
      assert.deepEqual(reopened.map(o => [o.openCents, o.obligation_date]), [[1000, issued.invoice_date], [1516, null]]);
      assert.equal(state.billedCents, before.billedCents + 2516);

      mock.timers.tick(24 * 60 * 60 * 1000);
      await ctx.run(scope.entityId, () => deletePaymentCore(db, { accountId: 1, paymentId: reversal.payment_id, allowReversal: true }));
      const after = await ledger.read(db, scope);
      assert.equal(after.billedCents, before.billedCents);
      assert.equal((await ledger.read(db, scope, { asOf: reversal.payment_date, recordedThrough: state.recordedThrough })).billedCents,
         state.billedCents);
      assert.deepEqual(after.obligations.map(o => [o.obligation_id, o.openCents]), [
         [other.obligation_id, 4000], ...reopened.map(o => [o.obligation_id, 0])
      ]);
      assert.deepEqual(after.applications.map(a => [a.obligation_id, a.amount, a.effective_date, a.compatibility_payment_id]),
         reopened.map(o => [o.obligation_id, o.amount, reversal.payment_date, null]));
      assert.deepEqual((await db('payment_receipts')).map(r => r.source_key), ['legacy-payment/7']);
   });

   it('posts the cancellation on the reopened day with the latest carrying invoice', async () => {
      const reversal = { ...base, payment_id: 8, payment_date: '2026-11-01' };
      const obligation = { ...base, obligation_id: 1, amount: '25.16', effective_date: new Date('2026-11-01T07:00:00Z'),
         source_key: 'legacy-payment-reversal/8/legacy_reconstructed' };
      const db = fixture({ ar_obligations: [obligation], ar_obligation_carriers: [
         { ...base, obligation_id: 1, carrier_id: 1, invoice_id: issued.customer_invoice_id },
         { ...base, obligation_id: 1, carrier_id: 2, invoice_id: carrier.customer_invoice_id }
      ] });
      await sync(db, 'payment', original, { deletedReversal: reversal });
      const [offset] = await db('ar_applications');
      assert.equal(offset.effective_date, reversal.payment_date);
      assert.equal(offset.carrying_invoice_id, carrier.customer_invoice_id);
   });

   it('reopens only the bounced $100 of a $300 credit use funded by two checks', async () => {
      const checks = [{ ...original, payment_amount: '-100.00' }, { ...original, payment_id: 8, payment_amount: '-200.00' }];
      const lot = { ...base, credit_id: 3, kind: 'statement_credit', source_key: 'issue-pending-credit/10',
         amount: '300.00', effective_date: opening.as_of, created_at: recorded };
      const debt = { ...base, obligation_id: 4, original_invoice_id: 11, source_key: 'issue/11', source_kind: 'issued_charges',
         amount: '300.00', obligation_date: opening.as_of, effective_date: opening.as_of, created_at: recorded };
      const use = { ...base, application_id: 5, obligation_id: debt.obligation_id, carrying_invoice_id: 11, credit_id: lot.credit_id,
         amount: '300.00', source_kind: 'statement_credit', direction: 1, effective_date: opening.as_of, created_at: recorded };
      const db = fixture({
         customer_payments: checks, ar_derivations: [{ ...opening, manifest: { sources: [], paymentSources: checks.map(p => ({ ...p, customer_invoice_id: null })) } }],
         ar_obligations: [debt], ar_applications: [use], client_credit_lots: [lot], client_credit_events: [
            { ...base, event_id: 6, credit_id: lot.credit_id, application_id: use.application_id, amount: use.amount,
               direction: -1, kind: 'application', effective_date: opening.as_of, created_at: recorded }
         ]
      });
      const reversal = { ...original, payment_id: 9, payment_amount: '100.00', payment_date: '2026-11-01' };
      await sync(db, 'payment', reversal, { reverseOf: checks[0].payment_id, carrierId: 11 });
      const state = await ledger.read(db, scope);
      assert.deepEqual(state.obligations.map(o => [o.original_invoice_id, o.openCents]), [[11, 10000]]);
      assert.equal(state.applications.reduce((sum, a) => sum + Number(a.amount) * a.direction, 0), 200);
      assert.equal(state.credits[0].availableCents, 0);
      assert.equal(state.billedCents, 10000);
   });

   it('reverses a recorded application once without adding another obligation', async () => {
      const db = fixture({
         ar_obligations: [{ ...base, obligation_id: 1, amount: '25.16', effective_date: opening.as_of,
            source_kind: 'legacy_reconstructed', created_at: recorded }],
         ar_applications: [{ ...base, application_id: 2, compatibility_payment_id: 7, obligation_id: 1,
            direction: 1, amount: '25.16', effective_date: opening.as_of, created_at: recorded }]
      });
      await reverse(db);
      const state = await ledger.read(db, scope);
      assert.equal(state.obligations.length, 1);
      assert.equal(state.billedCents, 2516);
      assert.equal(state.applications[1].reversal_of, 2);
      assert.equal(state.applications[1].effective_date, '2026-11-01');
   });
});
