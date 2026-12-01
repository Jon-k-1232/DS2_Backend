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
   for (const options of [
      {}, { sort: 'display_name', direction: 'asc', offset: 1, limit: 2 },
      { sort: 'last_payment_date', offset: 1, limit: 3 }, { search: ' ALPHA ', filter: '60' },
      { filter: 'unknown', excludeIds: [11] }, { search: '12', sort: 'total_outstanding' }, { offset: 99 }
   ]) {
      it('matches the sequential response bytes for ' + JSON.stringify(options), async () => {
         const input = { ...cutoff, ...options };
         const expected = await sequential.getAging(database(1), 9001, input, details);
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
