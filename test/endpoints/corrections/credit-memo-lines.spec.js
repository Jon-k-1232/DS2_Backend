'use strict';
const assert = require('assert').strict;
const { buildStubDb } = require('../billingReview/_stubDb');
const service = require('../../../src/endpoints/corrections/corrections-service');
const receipts = require('../../../src/endpoints/payments/receipts-service');
const ledger = require('../../../src/endpoints/payments/receipt-ledger');
const ctx = require('../../../src/endpoints/billingEntities/entity-context');

describe('issued invoice correction limits', () => {
   const parent = { account_id: 1, customer_id: 2, billing_entity_id: 3, customer_invoice_id: 4,
      invoice_date: '2025-01-01', total_charges: 100, total_write_offs: 0 };
   const args = { accountId: 1, invoiceId: 4, actorId: 5 };

   it('hides a different business before loading correction details, including legacy attributed invoices', async () => {
      for (const entityId of [3, null]) {
         const db = buildStubDb({ 'public.customer_invoices': [{ ...parent, billing_entity_id: entityId }] }, () => ({ rows: [{ id: 3 }] }));
         await assert.rejects(ctx.run(6, () => service.context(db, args)), { statusCode: 404 });
         assert.deepEqual(db._calls.queries.map(q => q.table), ['public.customer_invoices']);
      }
   });

   it('refuses a nonbillable line with a positive work value and a fully credited billable line', async () => {
      const payload = { transactions: { allTransactionRecords: [
         { transaction_id: 6, is_transaction_billable: false, total_transaction: 75 },
         { transaction_id: 7, is_transaction_billable: true, total_transaction: 10 }
      ] } };
      const stub = buildStubDb({ 'public.customer_invoices': [parent],
         invoice_issues: [{ account_id: 1, invoice_id: 4, payload }],
         credit_memo_lines: [{ account_id: 1, original_transaction_id: 7, amount: 10 }]
      });
      const trx = table => {
         const q = stub(table);
         if (table === 'rebill_links') q.orderByRaw = () => q;
         if (table === 'credit_memo_lines as l') q.whereNotExists = () => q;
         if (table === 'credit_memo_reversals as r') q.whereRaw = () => q;
         return q;
      };
      trx.raw = sql => sql.includes('ds2_locked_invoice') ? { rows: [{ number: 'INV-4' }] } : stub.raw(sql);
      const write = receipts.write, read = ledger.read;
      try {
         receipts.write = async (db, args, op, scope, fn) => fn(trx);
         ledger.read = async () => ({ derived: true, applications: [], obligations: [{ original_invoice_id: 4, openCents: 10000 }], ledgerFingerprint: 'x' });
         for (const tid of [6, 7]) {
            const body = { amount: 1, date: '2025-02-01', entityId: 3, reason: 'Pricing error',
               ledgerFingerprint: 'x', lines: [{ transactionId: tid, amount: 1 }] };
            await assert.rejects(service.memo(stub, { ...args, body }), e => e.statusCode === 409 && /original charge line/.test(e.message));
         }
         assert.equal((await stub('credit_memos')).length, 0);
      } finally { receipts.write = write; ledger.read = read; }
   });
});
