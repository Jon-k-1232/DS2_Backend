'use strict';
const { expect } = require('chai');
const knex = require('knex');
const { read } = require('../../../src/endpoints/invoice/createInvoice/statementExtras');

// The correction and receipt reads start together. Finish them in reverse table
// order and check that the statement still lists them in the original order.
describe('statement extras', () => {
   it('keeps correction table order when concurrent reads finish out of order', async () => {
      const tables = [['credit_memos', 'memo_id', 30], ['credit_memo_reversals', 'reversal_id', 20],
         ['invoice_voids', 'void_id', 10], ['client_refunds', 'refund_id', 0]];
      const db = knex({ client: 'pg' }), started = [];
      db.client.runner = builder => ({ run: async () => {
         const { sql, method } = builder.toSQL();
         if (sql.includes('AS cutoff')) return { rows: [{ cutoff: '2025-09-01T01:00:00.000000Z' }] };
         if (method === 'raw') return { rows: [] };
         const table = tables.find(([name]) => sql.includes(`from "${name}"`));
         if (table) {
            const [name, key, delay] = table;
            started.push(name);
            await new Promise(resolve => setTimeout(resolve, delay));
            return [{ customer_id: 7, [key]: 1, amount: '5.00', effective_date: '2025-08-01' }];
         }
         if (sql.includes('from "payment_receipts"')) return [{ customer_id: 7, receipt_id: 3 }];
         return [];
      } });
      const result = await read(db, { accountId: 1, entityId: 3, customerIds: [7, 8] }, {}, '2025-09-01');
      expect(started).to.have.length(4);
      expect(result.customerCorrections[7].map(c => [c.table, c.amount])).to.deep.equal([
         ['credit_memos', -5], ['credit_memo_reversals', 5], ['invoice_voids', -5], ['client_refunds', 5]]);
      expect(result.customerCorrections[8]).to.deep.equal([]);
      expect(result.customerReceipts[7].map(r => r.receipt_id)).to.deep.equal([3]);
      expect(result.customerCreditLots).to.deep.equal({ 7: [], 8: [] });
   });
});
