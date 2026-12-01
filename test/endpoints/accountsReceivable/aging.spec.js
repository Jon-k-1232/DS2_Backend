'use strict';
const context = require('../../../src/endpoints/billingEntities/entity-context');
const balances = require('../../../src/endpoints/payments/receipt-balances');
const aging = require('../../../src/endpoints/accountsReceivable/obligation-aging');
const sequential = require('../../helpers/h10-original')('src/endpoints/accountsReceivable/obligation-aging.js');

const cutoff = { asOf: '2025-06-30', recordedThrough: '2025-06-30T12:00:00.000001Z' };
const snapshot = '000003A1-00000F27-1';
const entities = [3, 1, 2].map(id => ({ billing_entity_id: id, name: 'Business ' + id }));
const customers = ['Zulu', 'Alpha', 'Alpha Ltd'].map((name, i) => ({
   customer_id: 12 - i, display_name: name, customer_name: name, business_name: null, is_customer_active: true
}));

function database(max) {
   const transactions = [];
   let active = 0;
   return {
      transactions,
      client: { pool: { max, numUsed: () => active, numPendingAcquires: () => 0 } },
      async transaction(fn, options) {
         active++;
         const queries = [];
         transactions.push({ queries, options });
         const trx = table => ({
            where(where) {
               expect(Number(where.account_id)).to.equal(9001);
               if (table === 'public.customers') return customers;
               expect(table).to.equal('public.billing_entities');
               return { orderBy: () => entities };
            }
         });
         trx.raw = async sql => {
            queries.push(sql);
            if (sql.includes('AS cutoff')) return { rows: [{ cutoff: new Date().toISOString() }] };
            return { rows: [{ snapshot }] };
         };
         try { return await fn(trx); } finally { active--; }
      }
   };
}

describe('all-businesses obligation aging', () => {
   const originalRead = balances.readMany;
   let active, peak;
   beforeEach(() => {
      active = peak = 0;
      balances.readMany = async (trx, { accountId, entityId, customerIds }, through) => {
         expect(accountId).to.equal(9001);
         expect(context.current()).to.equal(entityId);
         expect(through).to.deep.equal(cutoff);
         peak = Math.max(peak, ++active);
         // Finish businesses out of order, including rows with two null sort keys.
         await new Promise(resolve => setTimeout(resolve, entityId === 3 ? 10 : 1));
         active--;
         expect(context.current()).to.equal(entityId);
         return Object.fromEntries(customerIds.map(id => {
            const amount = entityId === 2 ? 0 : id * 101;
            const date = id === 10 ? null : id === 11 ? '2025-05-01' : '2025-06-15';
            return [id, { derived: true, billedCents: amount, credits: [], obligations: [{ openCents: amount, obligation_date: date }] }];
         }));
      };
   });
   afterEach(() => { balances.readMany = originalRead; });

   async function details(trx, accountId, options) {
      const ids = options.customerIds || customers.map(c => c.customer_id);
      return { rows: ids.map(customer_id => ({ customer_id, last_payment_date: null, statement_count: context.current() })) };
   }
   // a3b-D4 (deliberate change): rows whose sort key is null used to stay in input (business) order; they now end in client-then-business
   // order, as docs/invoicing/accounts-receivable.md promises. Everything else is still byte-for-byte the frozen sequential reader's.
   // The frozen reader is read unpaged, its null-key rows are reordered by that rule, and then the requested page is cut.
   async function expectedResponse(input) {
      const key = input.sort || 'oldest_days', offset = input.offset || 0, limit = input.limit || 50;
      const full = await sequential.getAging(database(1), 9001, { ...input, offset: 0, limit: Number.MAX_SAFE_INTEGER }, details);
      const nulls = full.rows.filter(r => r[key] == null).sort((a, b) => a.customer_id - b.customer_id || a.billing_entity_id - b.billing_entity_id);
      return { ...full, rows: [...full.rows.filter(r => r[key] != null), ...nulls].slice(offset, offset + limit) };
   }
   for (const options of [
      {}, { sort: 'display_name', direction: 'asc', offset: 1, limit: 2 },
      { sort: 'last_payment_date', offset: 1, limit: 3 }, { search: ' ALPHA ', filter: '60' },
      { filter: 'unknown', excludeIds: [11] }, { search: '12', sort: 'total_outstanding' }, { offset: 99 }
   ]) {
      it('matches the sequential response bytes for ' + JSON.stringify(options), async () => {
         const input = { ...cutoff, ...options };
         const expected = await expectedResponse(input);
         expect(peak).to.equal(1);
         const db = database(3);
         const actual = await aging.getAging(db, 9001, input, details);
         expect(JSON.stringify(actual)).to.equal(JSON.stringify(expected));
         expect(peak).to.equal(3);
         expect(db.transactions[0].queries).to.include('SELECT pg_export_snapshot() AS snapshot');
         for (const helper of db.transactions.slice(1)) {
            expect(helper.options).to.deep.equal({ isolationLevel: 'repeatable read', readOnly: true });
            expect(helper.queries[0]).to.equal(`SET TRANSACTION SNAPSHOT '${snapshot}'`);
         }
      });
   }
   it('a3b-D4: sorts Date keys chronologically and keeps client-then-business order for rows without a date', async () => {
      // Printed as text, Fri Mar 06 would sort before Wed Mar 04.
      const paid = { 12: new Date(2026, 2, 6), 11: new Date(2026, 2, 4) };
      const dated = async (trx, accountId, options) =>
         ({ rows: options.customerIds.map(customer_id => ({ customer_id, last_payment_date: paid[customer_id] || null })) });
      const keys = async direction => (await aging.getAging(database(3), 9001, { ...cutoff, sort: 'last_payment_date', direction, limit: 500 }, dated)).rows.map(r => r.entity_key);
      expect(await keys('asc')).to.deep.equal(['11:1', '11:3', '12:1', '12:3', '10:1', '10:3']);
      expect(await keys('desc')).to.deep.equal(['12:1', '12:3', '11:1', '11:3', '10:1', '10:3']);
   });

   it('a3b-D3: issued statement credit lowers the buckets oldest first, so they add up to the total', () => {
      const old = { openCents: 3000, obligation_date: '2025-03-01' }, recent = { openCents: 5000, obligation_date: '2025-06-20' }, unknown = { openCents: 1000, obligation_date: null };
      const sum = b => Object.entries(b).filter(([k]) => k.startsWith('bucket_')).reduce((n, [, amount]) => n + amount, 0);
      const net = aging.buckets([unknown, recent, old], '2025-06-30', 4000);
      expect([net.bucket_over_90, net.bucket_0_30, net.bucket_unknown]).to.deep.equal([0, 40, 10]);
      expect(sum(net)).to.equal(50);
      expect(sum(aging.buckets([recent], '2025-06-30', 2000))).to.equal(30);
      expect(sum(aging.buckets([recent], '2025-06-30', 99900)), 'credit beyond the debt leaves no negative bucket').to.equal(0);
      expect(aging.buckets([recent, old], '2025-06-30').bucket_over_90, 'without credit nothing changes').to.equal(30);
   });

   it('passes the live ledger cutoffs to the last-payment query', async () => {
      let detailOptions;
      balances.readMany = async (trx, { customerIds }) => Object.fromEntries(customerIds.map(id => [id, {
         derived: true, billedCents: 100, credits: [], obligations: [{ openCents: 100, obligation_date: null }]
      }]));
      const report = await context.run(1, () => aging.getAging(database(1), 9001, {}, (trx, accountId, options) => {
         detailOptions = options;
         return details(trx, accountId, options);
      }));
      expect(detailOptions.cutoff).to.deep.equal({ asOf: report.asOf, recordedThrough: report.recordedThrough });
      expect(detailOptions.historical).to.equal(false);
   });

   it('lists a flagged zero balance using the main reader on a wrapper without a pool', async () => {
      const db = database(1);
      delete db.client;
      const flag = { code: 'ABSORBED_WITHOUT_ABSORBER', invoiceNumbers: ['S-10'], openCents: 0 };
      balances.readMany = async (trx, { customerIds, entityId }) => Object.fromEntries(customerIds.map(id => [id, {
         derived: true, billedCents: id === 11 ? 100 : 0, credits: [],
         obligations: id === 11 ? [{ openCents: 100, obligation_date: null }] : [],
         ...(id === 10 && entityId === 1 ? { ledgerInconsistent: flag } : {})
      }]));
      const result = await aging.getAging(db, 9001, cutoff, details);
      expect(db.transactions).to.have.length(1);
      const flagged = result.rows.filter(r => r.customer_id === 10);
      expect(flagged).to.have.length(1);
      expect(flagged[0].total_outstanding).to.equal(0);
      expect(flagged[0].ledger_inconsistent).to.deep.equal({ code: flag.code, invoiceNumbers: flag.invoiceNumbers });
      for (const row of result.rows.filter(r => r.customer_id === 11)) expect(row).to.not.have.property('ledger_inconsistent');
   });

   it('uses only the exporter when the pool is full or one business is selected', async () => {
      for (const [selected, max] of [[null, 1], [1, 3]]) {
         const db = database(max);
         const result = await context.run(selected, () => aging.getAging(db, 9001, cutoff, details));
         expect(db.transactions).to.have.length(1);
         expect(db.transactions[0].queries.join(' ')).not.to.include('pg_export_snapshot');
         expect(Object.keys(result.entityTotals)).to.deep.equal(selected ? ['1'] : ['1', '2', '3']);
      }
   });

   it('settles the remaining readers before propagating a business read failure', async () => {
      const db = database(3);
      const failure = new Error('statement read failed');
      let caught;
      try {
         await aging.getAging(db, 9001, cutoff, async (...args) => {
            if (context.current() === 1) throw failure;
            return details(...args);
         });
      } catch (err) { caught = err; }
      expect(caught).to.equal(failure);
      expect(db.client.pool.numUsed()).to.equal(0);
      expect(active).to.equal(0);
   });
});
