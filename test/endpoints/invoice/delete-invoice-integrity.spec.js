'use strict';
// Deleting a statement is a financial write: it takes the ledger lock through lockCustomerLedger, so the
// domino guard queues a check for the client after the COMMIT, and nothing for a rolled-back deletion.
// Dummy data, stub database; the delete route's own handler over real HTTP.
const express = require('express');
const request = require('supertest');
const { buildStubDb } = require('../billingReview/_stubDb');
const tracker = require('../../../src/utils/integrityTracker');
require('../../../src/utils/integrityHook'); // installs the after-commit sink that queues checks
const checks = require('../../../src/endpoints/accountAudit/integrity/integrity-checks');
const root = '../../../src/endpoints/invoice/';
const ROUTE = '/deleteInvoice/:accountID/:invoiceID';

// Load a module with only its external I/O replaced. Restore Node's module cache immediately.
function isolated(entry, substitutes) {
   const pathname = require.resolve(entry), original = require.cache[pathname], restore = [];
   try {
      for (const [key, replacement] of Object.entries(substitutes)) {
         const p = require.resolve(key);
         restore.push([p, require.cache[p]]);
         require.cache[p] = { id: p, filename: p, loaded: true, exports: replacement };
      }
      delete require.cache[pathname];
      return require(pathname);
   } finally {
      restore.push([pathname, original]);
      for (const [p, row] of restore) { if (row) require.cache[p] = row; else delete require.cache[p]; }
   }
}

// A stub database whose transactions report BEGIN / COMMIT / ROLLBACK on one connection, as the query hook does.
function trackedDb(tables) {
   const base = buildStubDb(tables);
   const connection = {};
   const send = sql => tracker.observe(connection, tracker.classify(sql));
   const db = Object.assign(name => base(name), base);
   db.transaction = async cb => {
      send('BEGIN;');
      try {
         const out = await base.transaction(trx => { trx.client = { connection }; return cb(trx); });
         send('COMMIT;');
         return out;
      } catch (error) { send('ROLLBACK;'); throw error; }
   };
   return db;
}

describe('deleting a statement queues an integrity check after the commit', () => {
   const invoice = { customer_invoice_id: 5, account_id: 9001, customer_id: 7, billing_entity_id: 2, parent_invoice_id: null,
      invoice_number: 'INV-2026-00005', beginning_balance: 0, notes: null };
   const router = () => {
      require(root + 'invoice-router'); // every dependency cached first, so only the router sees the substitutes
      return isolated(root + 'invoice-router', {
         [root + 'invoice-service']: { getInvoiceByInvoiceRowID: async () => [{ ...invoice }], getLatestChildInvoice: async () => null, countRowsAbsorbedBy: async () => 0,
            deleteInvoice: (trx, id, accountId) => trx('customer_invoices').where({ account_id: Number(accountId), customer_invoice_id: Number(id) }).del(),
            getInvoices: async () => [] },
         [root + '../transactions/transactions-service']: { getTransactionsForInvoice: async () => [] },
         [root + '../payments/payments-service']: { getPaymentsForInvoice: async () => [] },
         [root + '../writeOffs/writeOffs-service']: { getWriteoffsForInvoice: async () => [] }
      });
   };
   const serve = db => {
      const layer = router().stack.find(l => l.route && l.route.path === ROUTE && l.route.methods.delete);
      expect(layer, 'DELETE route is registered').to.not.equal(undefined);
      const app = express();
      app.set('db', db);
      app.delete(ROUTE, (req, res, next) => { req.user = { user_id: 3, account_id: 9001, access_level: 'admin' }; next(); }, layer.route.stack[layer.route.stack.length - 1].handle);
      return app;
   };
   const world = extra => trackedDb({ customers: [{ account_id: 9001, customer_id: 7 }], customer_invoices: [{ ...invoice }],
      customer_transactions: [], customer_payments: [], customer_writeoffs: [], ...extra });

   const original = checks.queueClientCheck;
   let queued;
   beforeEach(() => { queued = []; checks.queueClientCheck = (a, c, d, entityIds) => { queued.push([a, c, d, entityIds]); return true; }; });
   afterEach(() => { checks.queueClientCheck = original; });

   it('a committed deletion queues one check for the client and the statement\'s business', async () => {
      const db = world();
      const res = await request(serve(db)).delete('/deleteInvoice/9001/5');
      expect(res.body.status).to.not.equal(500);
      expect(db._store.customer_invoices).to.deep.equal([]);
      // The ledger lock (FOR NO KEY UPDATE on the customer) was taken, and the scope was recorded under it.
      expect(db._calls.queries.filter(q => q.table === 'customers' && q.forUpdate).map(q => q.filters)).to.deep.equal([[{ account_id: 9001, customer_id: 7 }]]);
      expect(queued).to.deep.equal([[9001, 7, null, [2]]]);
   });

   it('a deletion that rolls back queues nothing', async () => {
      // The statement gained a line between the unlocked checks and the lock: the delete is refused inside the transaction.
      const db = world({ customer_transactions: [{ account_id: 9001, transaction_id: 1, customer_id: 7, customer_invoice_id: 5 }] });
      const res = await request(serve(db)).delete('/deleteInvoice/9001/5');
      expect(res.status).to.equal(409);
      expect(res.body).to.include({ status: 409, message: 'Invoice gained linked activity while being deleted; refresh and try again.' });
      expect(db._store.customer_invoices).to.have.length(1);
      expect(queued).to.deep.equal([]);
   });
});
