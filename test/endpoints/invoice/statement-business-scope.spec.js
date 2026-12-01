/**
 * Statement locks and absorption stay inside one billing business.
 *  - a2a-DEF-07: the zeroOutAbsorbedInvoices fallback (no absorbedRootIDs) only reads and
 *    zeroes rows of the new parent's own business, including the latest snapshot it copies
 *    for a frozen (reviewed split) root. It absorbs a chain only when that latest snapshot
 *    is positive (a later credit or zero child leaves it alone); the exact-chain path is unchanged.
 *  - a2b-D6: captureIssue only makes the issuing business's rows members (the business the
 *    guard trigger saved on invoice_issues), so a statement of business 1 never locks the
 *    same client's rows in business 2.
 *
 * No database: the real query builders are compiled with knex (pg dialect) and recorded.
 */
const { expect } = require('chai');
const pg = require('knex')({ client: 'pg' });
const invoiceService = require('../../../src/endpoints/invoice/invoice-service');
const { captureIssue } = require('../../../src/endpoints/invoice/sentInvoiceLocks');

const recording = (rowsFor = () => [], rawFor = () => undefined) => {
   const captured = [];
   const wrap = qb => {
      const clone = qb.clone.bind(qb);
      qb.clone = () => wrap(clone());
      qb.then = (resolve, reject) => {
         const query = qb.toSQL();
         captured.push(query);
         return Promise.resolve(rowsFor(query)).then(resolve, reject);
      };
      return qb;
   };
   const db = (...args) => wrap(pg(...args));
   db.select = (...args) => wrap(pg.select(...args));
   db.raw = (...args) => rawFor(...args) || pg.raw(...args);
   return { db, captured };
};

const NEW_BUSINESS = "(SELECT ds2_effective_entity(ci_new.account_id, 'customer_invoices', ci_new.customer_invoice_id, ci_new.billing_entity_id) FROM public.customer_invoices ci_new WHERE ci_new.customer_invoice_id = ?)";
const OWN_BUSINESS = `ds2_effective_entity(account_id, 'customer_invoices', customer_invoice_id, billing_entity_id) IS NOT DISTINCT FROM ${NEW_BUSINESS}`;

describe('a2a-DEF-07 absorption fallback stays in the new statement\'s business', () => {
   const newParent = { customer_invoice_id: 900, invoice_number: 'INV-900', invoice_date: '2026-11-30' };

   it('scopes both the candidate read and the UPDATE to the new parent\'s business', async () => {
      const { db, captured } = recording();
      await invoiceService.zeroOutAbsorbedInvoices(db, 1, 7, newParent);
      const read = captured.find(q => q.method === 'select');
      const write = captured.find(q => q.method === 'update');
      for (const q of [read, write]) {
         expect(q.sql).to.include(OWN_BUSINESS);
         expect(q.sql).to.include('"remaining_balance_on_invoice" > ?');
         expect(q.bindings.filter(b => b === 900).length).to.be.at.least(3);
      }
   });

   it('closes a split root from its own business\'s latest snapshot when business B owns the newest child', async () => {
      // Root 50 is a reviewed split: A's open child 51, then B's newer child 52.
      const ownChild = { account_id: 1, customer_id: 7, customer_invoice_id: 51, parent_invoice_id: 50, billing_entity_id: 1, invoice_number: 'INV-50',
         remaining_balance_on_invoice: '40.00', notes: null, created_at: '2026-10-01T00:00:00Z' };
      const otherChild = { ...ownChild, customer_invoice_id: 52, billing_entity_id: 2, remaining_balance_on_invoice: '100.00', created_at: '2026-10-02T00:00:00Z' };
      const { db, captured } = recording(q => {
         // The latest-snapshot read: without the business filter it would see B's newer child.
         if (q.method === 'first') return q.sql.includes(OWN_BUSINESS) ? ownChild : otherChild;
         return q.method === 'select' ? [ownChild] : [];
      }, sql => (/ds2_locked_invoice/.test(sql) ? Promise.resolve({ rows: [{ number: 'INV-50' }] }) : undefined));
      await invoiceService.zeroOutAbsorbedInvoices(db, 1, 7, newParent);

      const latest = captured.find(q => q.method === 'first');
      expect(latest.sql).to.include(OWN_BUSINESS);
      expect(latest.bindings).to.include(50);
      const insert = captured.find(q => q.method === 'insert');
      expect(insert, 'a zero child is appended for the frozen root').to.exist;
      expect(insert.sql).to.include('"billing_entity_id"');
      expect(insert.sql).to.include(NEW_BUSINESS);
      expect(insert.bindings).to.include(900);
      // Copied from A's snapshot, never B's: B's row id and balance are not written.
      expect(insert.bindings).to.not.include(52);
      expect(insert.bindings).to.not.include('100.00');
      expect(insert.bindings).to.include(50);
      expect(insert.bindings).to.include('[absorbed_by:INV-900@2026-11-30]');
      // The frozen root is excluded from the UPDATE, which stays in the business.
      const update = captured.find(q => q.method === 'update');
      expect(update.sql).to.include(OWN_BUSINESS);
      expect(update.sql).to.include('not in');
   });

   it('absorbs a reviewed opening slice right after a split, before the issuing business has a child', async () => {
      // Root 50's public row stays in business 1; the split gave business 2 a $40 slice, which
      // only the allocation-aware view shows (same identity, business 2, the slice's balance).
      const slice = { account_id: 1, customer_id: 7, customer_invoice_id: 50, parent_invoice_id: null, billing_entity_id: 2, invoice_number: 'INV-50',
         remaining_balance_on_invoice: '40.00', notes: 'Legacy opening balance attributed to this business.', created_at: '2026-01-01T00:00:00Z' };
      const VIEW = 'from "billing_scope"."customer_invoices"';
      const { db, captured } = recording(q => {
         if (q.sql.includes('"billing_cutover_positions"')) return { position_id: 1 };
         if (!q.sql.includes(VIEW)) return q.method === 'first' ? undefined : [];
         return q.method === 'first' ? slice : [slice];
      }, sql => (/ds2_locked_invoice/.test(sql) ? Promise.resolve({ rows: [{ number: null }] }) : undefined));
      db.client = {};
      await invoiceService.zeroOutAbsorbedInvoices(db, 1, 7, newParent);

      const read = captured.find(q => q.method === 'select');
      expect(read.sql).to.include(VIEW);
      expect(read.sql).to.include(OWN_BUSINESS);
      const latest = captured.find(q => q.method === 'first' && q.sql.includes('"customer_invoice_id" = ?'));
      expect(latest.sql).to.include(VIEW);
      expect(latest.sql).to.include(OWN_BUSINESS);
      const insert = captured.find(q => q.method === 'insert');
      expect(insert, 'the slice\'s business appends its zero child').to.exist;
      expect(insert.sql).to.include('insert into "customer_invoices"');
      expect(insert.sql).to.include(NEW_BUSINESS);
      expect(insert.bindings).to.include(50);
      expect(insert.bindings).to.include('[absorbed_by:INV-900@2026-11-30]');
      // The write stays on the public table; the frozen split root is never updated.
      const update = captured.find(q => q.method === 'update');
      expect(update.sql).to.include('update "customer_invoices"');
      expect(update.sql).to.not.include('billing_scope');
      expect(update.sql).to.include('not in');
   });

   // Root 50 is older and was positive; its latest business-specific snapshot decides.
   const opening = { account_id: 1, customer_id: 7, customer_invoice_id: 50, parent_invoice_id: null, billing_entity_id: 2, invoice_number: 'INV-50',
      remaining_balance_on_invoice: '40.00', notes: null, created_at: '2026-01-01T00:00:00Z' };
   const runWithLatest = async latest => {
      const { db, captured } = recording(q => {
         if (q.method === 'first') return q.sql.includes(OWN_BUSINESS) ? latest : undefined;
         return q.method === 'select' ? [opening] : [];
      }, sql => (/ds2_locked_invoice/.test(sql) ? Promise.resolve({ rows: [{ number: 'INV-50' }] }) : undefined));
      await invoiceService.zeroOutAbsorbedInvoices(db, 1, 7, newParent);
      return captured;
   };
   const leftAlone = captured => {
      expect(captured.find(q => q.method === 'insert'), 'no zero child is appended').to.equal(undefined);
      const update = captured.find(q => q.method === 'update');
      expect(update.sql).to.include(OWN_BUSINESS);
      expect(update.sql).to.include('not in');
      expect(update.bindings).to.include(50);
   };

   it('keeps a split opening\'s later $10 credit: a positive opening followed by a credit is not absorbed', async () => {
      const credit = { ...opening, customer_invoice_id: 53, parent_invoice_id: 50, remaining_balance_on_invoice: '-10.00', created_at: '2026-02-01T00:00:00Z' };
      const captured = await runWithLatest(credit);
      const latest = captured.find(q => q.method === 'first');
      expect(latest.sql).to.include(OWN_BUSINESS);
      expect(latest.bindings).to.include(50);
      leftAlone(captured);
   });

   it('appends no second absorption marker to a chain whose latest child is already zero', async () => {
      const closed = { ...opening, customer_invoice_id: 54, parent_invoice_id: 50, remaining_balance_on_invoice: '0.00',
         notes: '[absorbed_by:INV-800@2026-10-31]', created_at: '2026-10-31T00:00:00Z' };
      // No insert, and the UPDATE excludes the root, so its rows never get the new marker.
      leftAlone(await runWithLatest(closed));
   });

   it('leaves the exact-chain path (absorbedRootIDs passed by every production caller) unchanged', async () => {
      const { db, captured } = recording();
      await invoiceService.zeroOutAbsorbedInvoices(db, 1, 7, newParent, [5]);
      expect(captured.length).to.equal(2);
      for (const q of captured) expect(q.sql).to.not.include('ds2_effective_entity');
   });
});

describe('a2b-D6 captureIssue members are the issuing business\'s own rows only', () => {
   // The parent row may be any business slice of a split root when read unscoped; the
   // issue row carries the issuing business the guard trigger saved (here 4).
   const parent = { account_id: 1, customer_id: 7, billing_entity_id: 3, customer_invoice_id: 500, invoice_number: 'INV-500', invoice_file_location: 'k', total_amount_due: 100 };
   const run = async payload => {
      const { db, captured } = recording(q => (q.method === 'insert' ? [{ account_id: 1, invoice_id: 500, invoice_number: 'INV-500', artifact_key: 'k', billing_entity_id: 4 }] : []));
      await captureIssue(db, parent, payload, 9);
      return captured.filter(q => q.method === 'select');
   };
   const keys = { customer_invoices: 'customer_invoice_id', customer_transactions: 'transaction_id', customer_payments: 'payment_id',
      customer_writeoffs: 'writeoff_id', customer_retainers_and_prepayments: 'retainer_id', retainer_events: 'event_id' };

   for (const payload of [{ includeCreditStatement: false }, null]) {
      it(`filters every compatibility table and retainer events by the saved issuing business (${payload ? 'new' : 'legacy'} issue)`, async () => {
         const selects = await run(payload);
         for (const [table, key] of Object.entries(keys)) {
            const q = selects.find(s => s.sql.startsWith(`select * from "${table}"`));
            expect(q, table).to.exist;
            expect(q.sql, table).to.include(`ds2_effective_entity(account_id, ?, "${key}", billing_entity_id) IS NOT DISTINCT FROM ?::integer`);
            expect(q.bindings, table).to.include(table);
            expect(q.bindings, table).to.include(4);
            // No scalar issuer lookup: an unscoped split root has one row per business.
            expect(q.sql, table).to.not.include('FROM customer_invoices p');
         }
      });
   }

   it('freezes only the saved issuing business\'s members in every table when the parent row is another allocation', async () => {
      // Two allocations: business 3 (the unscoped parent row read) and business 4 (the issuer).
      const two = (table, key, extra = {}) => [3, 4].map(e => ({ account_id: 1, customer_id: 7, billing_entity_id: e, [key]: e * 10 + 1, ...extra }));
      const store = {
         customer_payments: two('customer_payments', 'payment_id'), retainer_events: two('retainer_events', 'event_id'),
         ar_obligations: two('ar_obligations', 'obligation_id'), payment_receipts: two('payment_receipts', 'receipt_id'),
         credit_memos: two('credit_memos', 'memo_id'), invoice_voids: two('invoice_voids', 'void_id'),
         recurring_charge_occurrences: two('recurring_charge_occurrences', 'occurrence_id', { state: 'issued' }),
         recurring_occurrence_events: [31, 41].map(o => ({ account_id: 1, occurrence_id: o, event_id: o + 100 }))
      };
      const table = sql => (sql.match(/^select \* from "([a-z_]+)"/) || [])[1];
      const { db, captured } = recording(q => {
         if (q.method === 'insert') return [{ account_id: 1, invoice_id: 500, invoice_number: 'INV-500', artifact_key: 'k', billing_entity_id: 4 }];
         const rows = store[table(q.sql)] || [];
         if (table(q.sql) === 'recurring_occurrence_events') return rows.filter(r => q.bindings.includes(r.occurrence_id));
         // A stand-in for each business predicate: the business is the bound entity.
         return rows.filter(r => q.bindings.includes(r.billing_entity_id));
      });
      await captureIssue(db, parent, { includeCreditStatement: false }, 9);

      const members = captured.filter(q => q.method === 'insert' && q.sql.startsWith('insert into "invoice_statement_members"'))
         .flatMap(q => q.bindings.filter(b => typeof b === 'string' && b.startsWith('{')).map(b => JSON.parse(b)));
      const frozen = members.filter(m => m.billing_entity_id !== undefined);
      expect(frozen.length, 'one member per business-4 row').to.equal(7);
      for (const row of frozen) expect(row.billing_entity_id).to.equal(4);
      expect(members.filter(m => m.event_id === 141).length, 'the issued occurrence\'s event').to.equal(1);
      expect(members.filter(m => m.event_id === 131).length, 'business 3 occurrence events stay unlocked').to.equal(0);
      for (const name of ['ar_obligations', 'credit_memos', 'recurring_charge_occurrences']) {
         const q = captured.find(s => s.method === 'select' && table(s.sql) === name);
         expect(q.bindings, name).to.include(4);
         expect(q.bindings, name).to.not.include(3);
      }
   });

   it('reads the legacy issuance boundary from the public row, never the split-root view', async () => {
      const selects = await run(null);
      const boundaries = selects.filter(s => s.sql.includes('(SELECT created_at FROM'));
      expect(boundaries.length).to.be.at.least(1);
      for (const q of boundaries) expect(q.sql).to.include('(SELECT created_at FROM public.customer_invoices WHERE customer_invoice_id=?)');
   });
});
