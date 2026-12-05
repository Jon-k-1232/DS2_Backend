'use strict';
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const knex = require('knex');
const { scan, resolve } = require('../../../src/endpoints/duplicates/duplicates-service');
const entityContext = require('../../../src/endpoints/billingEntities/entity-context');

const args = { accountId: 1, actorId: 9, body: { customerId: 2, reason: 'Review possible duplicates' } };
const scope = { account_id: 1, customer_id: 2, billing_entity_id: 3 };
const retainers = 'customer_retainers_and_prepayments';
const retainer = { ...scope, retainer_id: 10, starting_amount: -50, created_at: '2026-10-02T15:00:00Z',
   type_of_hold: 'Retainer', form_of_payment: 'Cash', display_name: 'Tax preparation' };
const payment = { ...scope, payment_id: 10, payment_amount: -50, payment_date: '2026-10-02', form_of_payment: 'Cash' };
const receipt = { ...scope, receipt_id: 10, amount: 50, receipt_date: '2026-10-02', method: 'cash' };

describe('possible duplicates scan', () => {
   let db, sql;
   beforeEach(() => {
      sql = new DatabaseSync(':memory:');
      sql.exec(`
         CREATE TABLE customers (account_id, customer_id);
         INSERT INTO customers VALUES (1,2), (1,4), (5,6);
         CREATE TABLE customer_transactions (account_id, customer_id, transaction_id);
         CREATE TABLE ai_category_training_examples (account_id, transaction_id, timesheet_entry_id);
         CREATE TABLE customer_writeoffs (account_id, customer_id);
         CREATE TABLE customer_retainers_and_prepayments (account_id, customer_id, billing_entity_id, retainer_id,
            starting_amount, created_at, type_of_hold, form_of_payment, display_name, payment_reference_number, parent_retainer_id);
         CREATE TABLE customer_payments (account_id, customer_id, billing_entity_id, payment_id INTEGER,
            payment_amount, payment_date, form_of_payment, payment_reference_number, note);
         CREATE TABLE payment_receipts (account_id, customer_id, billing_entity_id, receipt_id, amount, receipt_date, method, reference, source_kind);
         CREATE TABLE receipt_events (account_id, receipt_id, kind);
         CREATE TABLE duplicate_flags (duplicate_id INTEGER PRIMARY KEY, account_id, customer_id, kind, record_id,
            canonical_id, record_snapshot, canonical_snapshot, reason, detected_by, status DEFAULT 'open', resolved_by, resolved_at, resolution_reason);
         CREATE UNIQUE INDEX duplicate_pair ON duplicate_flags(account_id, kind, min(record_id,canonical_id), max(record_id,canonical_id));
         CREATE TABLE duplicate_history (history_id INTEGER PRIMARY KEY, account_id, duplicate_id, actor_id, action, reason, before_value, after_value);
      `);
      sql.function('set_config', (_name, value, _local) => value);
      sql.function('clock_timestamp', () => '2026-10-03T12:00:00Z');
      db = knex({ client: 'pg' });
      // Run Knex's actual selects, inserts, conflict handling and updates locally.
      // SQLite has no row lock clauses and calls scalar LEAST/GREATEST min/max.
      db.isTransaction = true;
      db.client.runner = builder => ({ run: async () => {
         const q = builder.toSQL();
         if (q.sql.startsWith('SELECT ds2_locked_invoice')) {
            assert.deepEqual(q.bindings, [retainers, 11, 1]);
            return { rows: [{ number: 'INV-12' }] };
         }
         const statement = q.sql.replace(/ for (?:no key )?update$/i, '').replace(/\bLEAST\(/g, 'min(').replace(/\bGREATEST\(/g, 'max(');
         const rows = sql.prepare(statement).all(...q.bindings);
         return q.method === 'first' ? rows[0] : rows;
      } });
   });
   afterEach(async () => { sql.close(); await db.destroy(); });

   it('flags one pair of identical retainers and preserves its dismissal across rescans', async () => {
      await db(retainers).insert([retainer, { ...retainer, retainer_id: 11 }]);
      assert.equal((await scan(db, args)).created, 1);
      const [flag] = await db('duplicate_flags');
      assert.deepEqual([flag.kind, flag.record_id, flag.canonical_id, flag.reason], ['retainer', 11, 10, args.body.reason]);
      await resolve(db, { ...args, duplicateId: flag.duplicate_id, body: { action: 'dismiss', reason: 'Two separate deposits' } });
      assert.equal((await scan(db, args)).created, 0);
      assert.deepEqual((await db('duplicate_flags')).map(f => f.status), ['dismissed']);
      assert.deepEqual((await db('duplicate_history').where({ duplicate_id: flag.duplicate_id }).orderBy('history_id')).map(h => h.action), ['flag', 'dismiss']);
      assert.equal((await db(retainers)).length, 2);
   });

   for (const [name, change] of [
      ['different amounts', { starting_amount: -50.01 }], ['different billing days', { created_at: '2026-10-03T15:00:00Z' }],
      ['different businesses', { billing_entity_id: 4 }], ['different clients', { customer_id: 4 }],
      ['another account', { account_id: 5, customer_id: 6 }], ['a balance snapshot', { parent_retainer_id: 10 }],
      ['a missing reference on only one entry', { payment_reference_number: 'check 1' }]
   ]) it('skips retainers with ' + name, async () => {
      await db(retainers).insert(retainer);
      await db(retainers).insert({ ...retainer, retainer_id: 11, ...change });
      assert.equal((await scan(db, args)).created, 0);
   });

   it('finds unlabeled deposits, standalone legacy payments and cash receipts without references', async () => {
      for (const id of [10, 11]) {
         await db(retainers).insert({ ...retainer, retainer_id: id, display_name: null });
         await db('customer_payments').insert({ ...payment, payment_id: id });
         await db('payment_receipts').insert({ ...receipt, receipt_id: id });
      }
      await db('customer_payments').insert({ ...payment, payment_id: 12, form_of_payment: 'Receipt application' });
      assert.equal((await scan(db, args)).created, 3);
      const flags = await db('duplicate_flags').orderBy('kind');
      assert.deepEqual(flags.map(f => [f.kind, f.record_id, f.canonical_id]), [
         ['payment', 11, 10], ['payment_receipt', 11, 10], ['retainer', 11, 10]
      ]);
   });

   it('matches normalized receipt references and skips different or absent references', async () => {
      for (const [i, reference] of ['Check  123', ' check 123 ', 'check 456', null].entries()) {
         await db('payment_receipts').insert({ ...receipt, receipt_id: i + 1, reference });
      }
      assert.equal((await scan(db, args)).created, 1);
      const [flag] = await db('duplicate_flags');
      assert.deepEqual([flag.record_id, flag.canonical_id], [2, 1]);
   });

   it('excludes a reversed receipt while still flagging duplicate re-entries', async () => {
      for (const id of [10, 11, 12]) await db('payment_receipts').insert({ ...receipt, receipt_id: id });
      await db('receipt_events').insert([
         { account_id: 1, receipt_id: 10, kind: 'reversed' },
         { account_id: 1, receipt_id: 11, kind: 'application_corrected' },
         { account_id: 5, receipt_id: 12, kind: 'reversed' }
      ]);
      assert.equal((await scan(db, args)).created, 1);
      const [flag] = await db('duplicate_flags');
      assert.deepEqual([flag.kind, flag.record_id, flag.canonical_id], ['payment_receipt', 12, 11]);
   });

   it('excludes a legacy payment with a reversal posting even if its own note is blank', async () => {
      for (const id of [10, 11, 12]) await db('customer_payments').insert({ ...payment, payment_id: id });
      await db('customer_payments').insert([
         { ...payment, payment_id: 13, payment_amount: 50, note: '[reversal of payment #10] Entry error' },
         { ...payment, account_id: 5, payment_id: 14, payment_amount: 50, note: '[reversal of payment #12] Entry error' }
      ]);
      assert.equal((await scan(db, args)).created, 1);
      const [flag] = await db('duplicate_flags');
      assert.deepEqual([flag.kind, flag.record_id, flag.canonical_id], ['payment', 12, 11]);
   });

   it('reviews two legacy deposits once even after receipt headers were derived', async () => {
      for (const id of [10, 11]) {
         await db(retainers).insert({ ...retainer, retainer_id: id });
         await db('payment_receipts').insert({ ...receipt, receipt_id: id, source_kind: 'legacy_retainer' });
      }
      assert.equal((await scan(db, args)).created, 1);
      assert.equal((await db('duplicate_flags').first()).kind, 'retainer');
   });

   it('only scans receipt headers for the selected business', async () => {
      for (const [id, business] of [[10, 3], [11, 3], [12, 4], [13, 4]]) {
         await db('payment_receipts').insert({ ...receipt, receipt_id: id, billing_entity_id: business });
      }
      assert.equal((await entityContext.run(4, () => scan(db, args))).created, 1);
      const [flag] = await db('duplicate_flags');
      assert.deepEqual([flag.record_id, flag.canonical_id], [13, 12]);
   });

   it('allows review of a sent retainer while enforcing its removal lock', async () => {
      await db(retainers).insert([retainer, { ...retainer, retainer_id: 11 }]);
      assert.equal((await scan(db, args)).created, 1);
      const [flag] = await db('duplicate_flags');
      await assert.rejects(resolve(db, { ...args, duplicateId: flag.duplicate_id, body: { action: 'remove', reason: 'Duplicate deposit' } }),
         { code: 'SENT_INVOICE_LOCKED', statusCode: 409 });
      assert.equal((await db('duplicate_flags').first()).status, 'open');
      assert.equal((await db(retainers)).length, 2);
   });
});
