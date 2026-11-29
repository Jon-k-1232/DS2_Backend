'use strict';
const assert = require('assert').strict;
const { randomUUID } = require('crypto');
const { buildStubDb } = require('../billingReview/_stubDb');
const receipts = require('../../../src/endpoints/payments/receipts-service');
const ledger = require('../../../src/endpoints/payments/receipt-ledger');
const exceptions = require('../../../src/endpoints/invoice/invoiceExceptions');
const { linkStatements } = require('../../../src/endpoints/payments/receipt-statement-exceptions');
const archives = require('../../../src/pdfCreator/zipOrchestrator');
const storage = require('../../../src/utils/s3');

const base = { account_id: 1, customer_id: 2, billing_entity_id: 3 };
const scope = { accountId: 1, customerId: 2, entityId: 3 };
const date = '2020-01-15';
const payment = (id, amount = 1) => ({ ...base, payment_id: id, payment_amount: -amount, form_of_payment: 'Receipt application' });
const app = p => ({ ...base, billing_entity_id: p.billing_entity_id, receipt_id: 7, application_id: p.payment_id,
   obligation_id: p.payment_id, compatibility_payment_id: p.payment_id, effective_date: date, amount: String(-p.payment_amount), direction: 1 });
const args = extra => ({ accountId: 1, actorId: 4, receiptId: 7, key: randomUUID(), body: { reason: 'NSF', ledgerFingerprint: 'fixture', ...extra } });

function fixture(payments) {
   const apps = payments.map(app);
   const stub = buildStubDb({
      customers: [base], 'public.billing_entities': [base], accounts: [{ account_id: 1, storage_slug: 'fixture' }],
      payment_receipts: [{ ...base, receipt_id: 7, method: 'check', source_kind: 'manual', receipt_date: date, created_at: date }],
      customer_payments: payments, ar_applications: apps
   });
   const rows = stub._store;
   function db(table) {
      const q = stub(table);
      if (table === 'ar_applications as rev') q.whereRaw = () => q;
      if (table === 'ar_applications as a') q.whereNotExists = () => {
         for (const r of rows.ar_applications.filter(a => a.reversal_of)) q.whereNot('application_id', r.reversal_of);
         return q;
      };
      if (table === 'invoice_issues') {
         const where = q.where;
         q.where = (...args) => {
            if (args[0] === 'issued_at' && args[2]?.then) {
               const boundary = args[1] === '>=' ? rows.payment_receipts[0] : rows.receipt_events.find(e => e.kind === 'reversed');
               return where('issued_at', args[1], boundary.created_at);
            }
            return where(...args);
         };
      }
      // Model the exception-state join used for the cumulative revision amount.
      if (table === 'invoice_exception_payments as ep') q.whereNot = (column, value) => {
         assert.equal(column, 'e.state');
         return q.whereIn('exception_id', rows.invoice_exceptions.filter(e => e.state !== value).map(e => e.exception_id));
      };
      const pk = { invoice_exceptions: 'exception_id', receipt_events: 'event_id', customer_payments: 'payment_id', ar_applications: 'application_id' }[table];
      if (pk) {
         const insert = q.insert;
         q.insert = row => insert({ [pk]: 1 + Math.max(0, ...(rows[table] || []).map(r => r[pk])),
            ...(table === 'invoice_exceptions' && { state: 'flagged' }), ...row });
      }
      return q;
   }
   db.raw = stub.raw;
   db.select = stub.select;
   db.insert = row => ({ into: table => db(table).insert(row) });
   db.transaction = fn => stub.transaction(() => fn(db));

   async function issue(id, balance, listed, members, business = 3) {
      const owner = { ...base, billing_entity_id: business }, number = 'INV-' + id;
      await db('customer_invoices').insert({ ...owner, customer_invoice_id: id, parent_invoice_id: null,
         invoice_number: number, invoice_date: date, remaining_balance_on_invoice: balance, created_at: date });
      // payment_records is the SELECT projection of the issue's frozen payment detail.
      await db('invoice_issues').insert({ ...owner, invoice_id: id, invoice_number: number, issued_at: date,
         payment_records: listed, payload: { payments: { allPaymentRecords: listed } } });
      const evidence = { account_id: 1, invoice_id: id };
      await db('invoice_statement_members').insert({ ...evidence, table_name: 'customer_invoices', record_id: id });
      for (const p of members) await db('invoice_statement_members').insert({ ...evidence, table_name: 'customer_payments', record_id: p.payment_id, snapshot: p });
      await db('invoice_revisions').insert({ ...evidence, revision: 0, issued_amount: balance, artifact_key: 'fixture/invoicing/' + number });
   }
   return { db, rows, issue, apps };
}

describe('complete receipt statement revisions', () => {
   const original = { read: ledger.read, get: storage.getObject, zip: archives.createAndSaveZip };
   beforeEach(() => {
      ledger.read = async () => ({ ledgerFingerprint: 'fixture' });
      storage.getObject = async () => ({ body: Buffer.from('%PDF-original') });
      archives.createAndSaveZip = async (_files, _account, _folder, name) => name;
   });
   afterEach(() => { ledger.read = original.read; storage.getObject = original.get; archives.createAndSaveZip = original.zip; });

   it('flags credited issues, restores each application on the carrier, and retries all revisions after a late failure', async () => {
      const first = payment(1, 20), held = { ...payment(2, 10), form_of_payment: 'Receipt credit', customer_invoice_id: 20 };
      const { db, rows, issue, apps } = fixture([first, held]);
      // The second application used held cash at finalize. The join at flag
      // reads the credit lot's origin receipt, and reversal follows its credit ID.
      Object.assign(rows.ar_applications[1], { receipt_id: null, credit_id: 8, origin_receipt_id: 7, source_kind: 'held_receipt' });
      await db('client_credit_lots').insert({ ...base, credit_id: 8, origin_receipt_id: 7, amount: '10.00', kind: 'held_receipt' });
      await db('client_credit_events').insert({ ...base, credit_id: 8, event_id: 1, direction: -1, amount: '10.00', kind: 'application' });
      await issue(10, 80, [first], [first]);
      await issue(20, 90, [], [first, held]);
      const flagged = await receipts.flag(db, args({ condition: 'bounced_check' }));
      assert.deepEqual(flagged.exceptions.map(e => e.invoiceId), [10, 20]);
      assert.deepEqual(rows.invoice_exception_payments.map(p => [p.invoice_id, p.payment_id]), [[10, 1], [20, 2]]);

      await issue(30, 100, [], [first, held]);
      for (const id of [10, 20]) await db('customer_invoices').where({ customer_invoice_id: id }).update({ notes: '[absorbed_by:INV-30]' });
      for (const a of apps) await db('ar_obligation_carriers').insert({ ...base, obligation_id: a.obligation_id, carrier_id: 1, invoice_id: 30 });
      const { reversals } = await receipts.reverse(db, args({}));
      assert.deepEqual(reversals.map(a => [a.reversal_of, a.carrying_invoice_id]), [[1, 30], [2, 30]]);
      const balances = () => rows.customer_invoices.filter(i => i.parent_invoice_id).map(i => [i.parent_invoice_id, i.remaining_balance_on_invoice]);
      assert.deepEqual(balances(), [[30, 120], [30, 130]]);
      const requested = args({ action: 'revision' });
      const save = archives.createAndSaveZip;
      archives.createAndSaveZip = async (...params) => {
         if (params[3].startsWith('INV-20_')) throw Error('archive write failed');
         return save(...params);
      };
      await assert.rejects(receipts.resolve(db, requested), /archive write failed/);
      assert.deepEqual(rows.invoice_revisions.map(r => r.revision), [0, 0, 0]);
      assert.deepEqual(rows.receipt_events.map(e => e.kind), ['exception_flagged', 'reversed']);
      archives.createAndSaveZip = save;
      const result = await receipts.resolve(db, requested);
      assert.deepEqual(result.results.map(r => r.issued_amount), [100, 100]);
      assert.deepEqual(rows.invoice_revisions.filter(r => r.revision === 1).map(r => r.invoice_id), [10, 20]);
      assert.deepEqual(await receipts.resolve(db, requested), result);
      assert.deepEqual(balances(), [[30, 120], [30, 130]]);
      assert.equal(rows.ar_applications.filter(a => a.direction === -1).length, 2);
      assert.equal(rows.receipt_events.filter(e => e.kind === 'resolved_revision').length, 1);
   });

   it('puts 101 verified applications in one receipt exception and retains the manual limit', async () => {
      const payments = Array.from({ length: 101 }, (_, n) => payment(n + 1));
      const { db, issue, rows } = fixture(payments);
      await issue(10, 0, payments, payments);
      assert.equal((await receipts.flag(db, args({ condition: 'bounced_check' }))).exceptions.length, 1);
      assert.equal(rows.invoice_exception_payments.length, 101);
      await assert.rejects(exceptions.flag(db, { accountId: 1, invoiceId: 10, actor: 4,
         body: { condition: 'bounced_check', reason: 'NSF', paymentIds: payments.map(p => p.payment_id) } }), /1 to 100/);
   });

   it('includes a statement that first listed the check between flag and reversal', async () => {
      const p = payment(1, 20);
      const { db, issue, rows } = fixture([p]);
      await issue(10, 100, [], []);
      assert.deepEqual((await receipts.flag(db, args({ condition: 'bounced_check' }))).exceptions, []);
      await issue(20, 80, [p], [p]);
      await db('customer_invoices').where({ customer_invoice_id: 10 }).update({ notes: '[absorbed_by:INV-20]' });
      await db('ar_obligation_carriers').insert({ ...base, obligation_id: 1, invoice_id: 20, carrier_id: 1 });
      const { reversals } = await receipts.reverse(db, args({ reason: '  returned check  ' }));
      assert.deepEqual(reversals.map(r => r.carrying_invoice_id), [20]);
      assert.equal(rows.invoice_exceptions[0].reason, 'returned check');
      assert.equal(JSON.parse(rows.invoice_history.find(h => h.event === 'exception_reversed').detail).reason, 'returned check');
      const { results } = await receipts.resolve(db, args({ action: 'revision' }));
      assert.deepEqual(results.map(r => r.issued_amount), [100]);
      assert.deepEqual(rows.invoice_revisions.filter(r => r.revision === 1).map(r => r.invoice_id), [20]);
   });

   it('replaces a cancelled invoice exception and returns 409 while another exception is active', async () => {
      const p = payment(1, 20), other = payment(2, 5);
      const { db, rows, issue } = fixture([p]);
      await issue(10, 75, [p, other], [p, other]);
      await db('ar_obligation_carriers').insert({ ...base, obligation_id: 1, invoice_id: 10, carrier_id: 1 });
      const flagged = await receipts.flag(db, args({ condition: 'bounced_check' }));
      const original = flagged.exceptions[0].exceptionId;
      const cancel = exceptionId => exceptions.transition(db, { accountId: 1, invoiceId: 10, actor: 4, exceptionId, action: 'cancel' });
      await cancel(original);
      const unrelated = await exceptions.recordFlag(db, rows.invoice_issues[0], 4, 'Another check', [other]);
      await assert.rejects(receipts.reverse(db, args({})), { statusCode: 409, message: 'Resolve the existing exception first.' });
      assert.equal(rows.ar_applications.length, 1);
      await cancel(unrelated.exception_id);

      await receipts.reverse(db, args({}));
      const { results } = await receipts.resolve(db, args({ action: 'revision' }));
      assert.deepEqual(results.map(r => r.issued_amount), [95]);
      assert.deepEqual(rows.invoice_exceptions.map(e => e.state), ['cancelled', 'cancelled', 'resolved_revision']);
      assert.deepEqual(rows.invoice_exception_payments.filter(p => p.reversal_id).map(p => p.exception_id), [results[0].exception_id]);
   });

   it('preserves a roll-forward resolved through the invoice route and only finishes the receipt as roll-forward', async () => {
      const p = payment(1, 20), { db, rows, issue } = fixture([p]);
      await issue(10, 80, [p], [p]);
      await db('ar_obligation_carriers').insert({ ...base, obligation_id: 1, invoice_id: 10, carrier_id: 1 });
      const flagged = await receipts.flag(db, args({ condition: 'bounced_check' }));
      await receipts.reverse(db, args({}));
      const input = { accountId: 1, invoiceId: 10, actor: 4, exceptionId: flagged.exceptions[0].exceptionId };
      const saved = await exceptions.transition(db, { ...input, action: 'roll_forward' });
      assert.deepEqual(await exceptions.resolveReceipt(db, { ...input, action: 'revision' }), saved);
      await assert.rejects(receipts.resolve(db, args({ action: 'revision' })), { statusCode: 409, message: /already resolved by roll forward/ });
      assert.deepEqual(rows.receipt_events.map(e => e.kind), ['exception_flagged', 'reversed']);
      const { results } = await receipts.resolve(db, args({ action: 'roll_forward' }));
      assert.deepEqual(results, [saved]);
      assert.equal(rows.receipt_events.at(-1).kind, 'resolved_roll_forward');
      assert.deepEqual(rows.invoice_revisions.map(r => r.revision), [0]);
      assert.equal(rows.invoice_history.filter(h => h.event === 'exception_resolved_roll_forward').length, 1);
   });

   it('recovers a previously reversed receipt with cumulative selections without changing its debt', async () => {
      const first = payment(1, 20), held = { ...payment(2, 10), form_of_payment: 'Receipt credit', customer_invoice_id: 20 };
      const { db, issue, rows } = fixture([first, held]);
      await issue(10, 80, [first], [first]);
      await issue(20, 90, [], [first, held]);
      await issue(30, 120, [], [first, held]);
      // Two other non-crediting statements have already been resolved by an admin.
      await issue(40, 120, [], [first, held]);
      await issue(50, 120, [], [first, held]);
      const previous = [];
      for (const [invoiceId, selected, state = 'reversed'] of [[10, [first]], [20, [first, held]], [30, [first, held]],
         [40, [first, held], 'resolved_revision'], [50, [first, held], 'resolved_roll_forward']]) {
         const [ex] = await db('invoice_exceptions').insert({ ...base, invoice_id: invoiceId, state, reason: 'NSF' }).returning('*');
         if (state === 'resolved_revision') await db('invoice_revisions').insert({ account_id: 1, invoice_id: invoiceId,
            exception_id: ex.exception_id, revision: 1, issued_amount: 150, artifact_key: 'archived-revision' });
         previous.push({ invoiceId, entityId: 3, exceptionId: ex.exception_id });
         await db('invoice_exception_payments').insert(selected.map(p => ({ account_id: 1, invoice_id: invoiceId, exception_id: ex.exception_id,
            payment_id: p.payment_id, amount: -p.payment_amount, reversal_id: 10 + p.payment_id })));
      }
      for (const id of [1, 2]) await db('ar_applications').insert({ ...app(id === 1 ? first : held), application_id: 10 + id,
         reversal_of: id, direction: -1, compatibility_payment_id: 10 + id, carrying_invoice_id: 30 });
      await db('receipt_events').insert({ ...base, receipt_id: 7, kind: 'exception_flagged', detail: { exceptions: previous } });
      await db('receipt_events').insert({ ...base, receipt_id: 7, kind: 'reversed', created_at: date, reason: 'NSF',
         detail: { applicationIds: [1, 2], reversalIds: [11, 12] } });
      const result = await receipts.resolve(db, args({ action: 'revision' }));
      assert.deepEqual(result.results.map(r => r.issued_amount), [100, 100]);
      assert.deepEqual(rows.invoice_revisions.filter(r => r.revision === 1).map(r => r.invoice_id), [40, 10, 20]);
      assert.deepEqual(rows.invoice_exceptions.filter(e => e.state === 'cancelled').map(e => e.invoice_id), [20, 30]);
      assert.deepEqual(rows.invoice_exceptions.filter(e => e.invoice_id >= 40).map(e => e.state), ['resolved_revision', 'resolved_roll_forward']);
      assert.deepEqual(rows.invoice_history.filter(h => h.event === 'exception_cancelled').map(h => h.invoice_id), [20, 30]);
      assert.equal(rows.ar_applications.length, 4);
   });

   it('requires the saved revision before treating a settled legacy link on a crediting statement as complete', async () => {
      const p = payment(1, 20), { db, rows, issue } = fixture([p]);
      await issue(10, 80, [p], [p]);
      await db('ar_obligation_carriers').insert({ ...base, obligation_id: 1, invoice_id: 10, carrier_id: 1 });
      const flagged = await receipts.flag(db, args({ condition: 'bounced_check' }));
      await receipts.reverse(db, args({}));
      const { exceptionId } = flagged.exceptions[0];
      await exceptions.transition(db, { accountId: 1, actor: 4, invoiceId: 10, exceptionId, action: 'revision' });

      // A pre-fix reversal retained only the application IDs. Exercise recovery
      // with both missing and complete archive metadata for the settled link.
      const event = rows.receipt_events.find(e => e.kind === 'reversed');
      delete event.detail.exceptions;
      event.created_at = date;
      const saved = rows.invoice_revisions.pop();
      const request = args({ action: 'revision' });
      await assert.rejects(receipts.resolve(db, request), { statusCode: 409, message: /Reconcile the existing resolution/ });
      assert.deepEqual(rows.receipt_events.map(e => e.kind), ['exception_flagged', 'reversed']);
      await db('invoice_revisions').insert(saved);
      assert.deepEqual((await receipts.resolve(db, request)).results, []);
      assert.deepEqual(rows.invoice_revisions.map(r => [r.revision, r.issued_amount]), [[0, 80], [1, 100]]);
      assert.deepEqual(rows.invoice_exceptions.map(e => e.state), ['resolved_revision']);
   });

   it('honors each business and an explicitly empty frozen payment list even on first membership', async () => {
      const a = payment(1), b = { ...payment(2), billing_entity_id: 4, form_of_payment: 'Receipt credit', customer_invoice_id: 20 }, old = payment(3);
      const { db, issue, rows } = fixture([a, b, old]);
      Object.assign(rows.ar_applications[1], { receipt_id: null, credit_id: 8, origin_receipt_id: 7, source_kind: 'held_receipt' });
      await db('client_credit_lots').insert({ ...base, billing_entity_id: 4, credit_id: 8, origin_receipt_id: 7, kind: 'held_receipt', amount: '1.00' });
      await issue(10, 10, [a], [a, old]);
      await issue(20, 20, [], [b], 4);
      await issue(30, 30, [], [a, old]);
      const { exceptions } = await receipts.flag(db, args({ condition: 'bounced_check' }));
      assert.deepEqual(exceptions.map(e => [e.invoiceId, e.entityId]), [[10, 3], [20, 4]]);
      assert.deepEqual(rows.invoice_exception_payments.map(p => p.payment_id), [1, 2]);
   });

   it('credits a legacy payment entered between its own business marker and another business\'s later statement', async () => {
      const old = { ...payment(1), created_at: '2020-01-09' }, between = { ...payment(2), created_at: '2020-01-12' };
      const { db, issue, rows } = fixture([old, between]);
      await db('customer_invoices').insert([
         { ...base, customer_invoice_id: 10, invoice_date: '2020-01-10', created_at: null, parent_invoice_id: null },
         { ...base, billing_entity_id: 4, customer_invoice_id: 20, invoice_date: '2020-01-13', created_at: null, parent_invoice_id: null }
      ]);
      await issue(30, 80, null, [old, between]);
      db.select = () => ({ from(table) {
         // All fixture parents have distinct dates and belong to one customer.
         // Model DISTINCT ON and the raw parent predicate; the real where
         // clauses choose the billing business and exclude the target itself.
         const q = db(table);
         q.andWhere = () => q.whereNull('parent_invoice_id');
         q.orderByRaw = () => q.orderBy('invoice_date', 'desc').limit(1);
         return q;
      } });
      const flagged = await receipts.flag(db, args({ condition: 'bounced_check' }));
      assert.deepEqual(flagged.exceptions.map(e => e.invoiceId), [30]);
      assert.deepEqual(rows.invoice_exception_payments.map(p => p.payment_id), [between.payment_id]);
   });

   it('uses the same-business previous marker and its inclusive date gate for a legacy issue with a same-day NULL timestamp predecessor', async () => {
      const old = { ...payment(1), created_at: '2020-01-14' }, sameDay = { ...payment(2), created_at: date };
      const { db, issue, apps, rows } = fixture([old, sameDay]);
      await issue(30, 80, null, [old, sameDay]);
      // Compile the real marker query. PostgreSQL DESC orders NULL first,
      // including a parent inserted before today's target on the same day.
      const pg = require('knex')({ client: 'pg' });
      db.select = (...fields) => {
         const q = pg.select(...fields);
         q.then = (resolve, reject) => {
            const { sql, bindings } = q.toSQL();
            assert.match(sql, /"billing_entity_id" = \? and "customer_invoice_id" < \?/);
            assert.match(sql, /order by customer_id, invoice_date DESC, created_at DESC, customer_invoice_id DESC/i);
            assert.deepEqual(bindings, [1, 2, 3, 30]);
            return Promise.resolve([{ ...base, customer_invoice_id: 12, invoice_date: date, created_at: null }]).then(resolve, reject);
         };
         return q;
      };
      db.raw = pg.raw.bind(pg);
      try {
         await linkStatements(db, scope, { receiptId: 7, actor: 4, reason: 'NSF', apps });
         assert.deepEqual(rows.invoice_exception_payments.map(p => p.payment_id), [2]);
      } finally { await pg.destroy(); }
   });
});
