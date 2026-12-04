'use strict';
const http = require('http');
const express = require('express');
const { buildStubDb } = require('../billingReview/_stubDb');
const router = require('../../../src/endpoints/invoice/statementDrafts/router');
const entityContext = require('../../../src/endpoints/billingEntities/entity-context');
const frozen = require('../../../src/endpoints/invoice/statementDrafts/frozen');
const auth = require('../../../src/endpoints/auth/auth-service');

// The router's role guards read a bearer token and resolve the role through the auth service,
// as the other route specs do: the token check and role lookup are stubbed, the guards are real.
const session = { role: 'Super Admin' };
const originalAuth = { verifyJwt: auth.verifyJwt, getUserRoleByEmail: auth.getUserRoleByEmail };
const stubAuth = () => {
   auth.verifyJwt = () => ({ sub: 'fixture' });
   auth.getUserRoleByEmail = async () => ({ access_level: session.role });
};
const restoreAuth = () => Object.assign(auth, originalAuth);

// Drives an express app in process: a real IncomingMessage carries the request and a real
// ServerResponse (with write/end captured) receives the reply. No server, socket or port is
// opened, so these specs make no loopback or network request.
function call(app, method, url, { body, headers = {} } = {}) {
   return new Promise((resolve, reject) => {
      const payload = body === undefined ? null : Buffer.from(JSON.stringify(body));
      const socket = { readableHighWaterMark: 16384, destroyed: false, destroy() {}, remoteAddress: '127.0.0.1' };
      const req = new http.IncomingMessage(socket);
      Object.assign(req, { method, url, complete: true, httpVersionMajor: 1, httpVersionMinor: 1 });
      req.headers = { host: 'localhost', authorization: 'Bearer fixture', ...Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v])) };
      if (payload) {
         req.headers['content-type'] = 'application/json';
         req.headers['content-length'] = String(payload.length);
         req.push(payload);
      }
      req.push(null);
      const res = new http.ServerResponse(req);
      const chunks = [];
      res.write = chunk => { if (chunk) chunks.push(Buffer.from(chunk)); return true; };
      res.end = chunk => {
         if (chunk) chunks.push(Buffer.from(chunk));
         const text = Buffer.concat(chunks).toString('utf8');
         const json = String(res.getHeader('content-type') || '').includes('json');
         resolve({ status: res.statusCode, headers: res.getHeaders(), text, body: json && text ? JSON.parse(text) : undefined });
         return res;
      };
      app.handle(req, res, err => (err ? reject(err) : resolve({ status: 404, headers: {}, text: '', body: undefined })));
   });
}
const post = (app, url, options) => call(app, 'POST', url, options);
const ok = async promise => {
   const res = await promise;
   expect(res.status, res.text).to.equal(200);
   return res;
};

// The real draft router behind the real entity-context middleware, exactly as app.js
// mounts it. The UI posts approve and discard with no entityId (body or query), so the
// request scope is empty and the draft's own business must be used.
describe('statement draft approve / discard routes', () => {
   beforeEach(stubAuth);
   afterEach(restoreAuth);
   const draft = (id, status = 'prepared', entity = 3) => ({ account_id: 1, draft_id: id, customer_id: 5, billing_entity_id: entity, status,
      work_through_date: '2026-11-30', totals: { preview: { invoiceTotal: 120 } }, sent_invoice_id: null });
   const entities = [{ account_id: 1, billing_entity_id: 3, name: 'Main', active: true, is_default: true },
      { account_id: 1, billing_entity_id: 4, name: 'Other', active: true, is_default: false }];
   const setup = (level = 'Super Admin') => {
      session.role = level;
      const db = buildStubDb({ statement_drafts: [draft(1), draft(2), draft(3, 'discarded'), draft(4, 'prepared', 4)], 'public.billing_entities': entities, 'public.accounts': [{ account_id: 1 }] });
      const app = express();
      app.set('db', db);
      app.use(express.json({ limit: '1mb' })); // app.js:73 parses the body before any router middleware reads entityId
      app.use((req, res, next) => { req.user = { user_id: 7, account_id: 1, access_level: level }; next(); });
      app.use('/invoices/drafts', entityContext.middleware, router);
      return { db, app };
   };
   const status = (db, id) => db._store.statement_drafts.find(d => d.draft_id === id).status;

   for (const level of ['Super Admin', 'Admin']) {
      it(`${level} approves a prepared draft (200) without sending an entityId`, async () => {
         const { db, app } = setup(level);
         const res = await post(app, '/invoices/drafts/1/approve/1/7');
         expect(res.status).to.equal(200);
         expect(res.body).to.include({ draftId: 1, status: 'approved', entityId: 3 });
         expect(status(db, 1)).to.equal('approved');
         expect(db._store.statement_drafts.find(d => d.draft_id === 1).approved_by_user_id).to.equal(7);
      });

      it(`${level} discards a prepared draft (200) without sending an entityId`, async () => {
         const { db, app } = setup(level);
         const res = await post(app, '/invoices/drafts/2/discard/1/7', { body: { reason: 'Prepared in error' } });
         expect(res.status).to.equal(200);
         expect(res.body).to.include({ draftId: 2, status: 'discarded' });
         expect(status(db, 2)).to.equal('discarded');
      });
   }

   it('an approved draft can still be discarded', async () => {
      const { db, app } = setup();
      await ok(post(app, '/invoices/drafts/1/approve/1/7'));
      await ok(post(app, '/invoices/drafts/1/discard/1/7', { body: { reason: 'Changed my mind' } }));
      expect(status(db, 1)).to.equal('discarded');
   });

   it('discard still requires a reason', async () => {
      const { db, app } = setup();
      const res = await post(app, '/invoices/drafts/1/discard/1/7', { body: {} });
      expect(res.status).to.equal(400);
      expect(status(db, 1)).to.equal('prepared');
   });

   it('refuses to change a closed draft (409) and an unknown draft (404)', async () => {
      const { db, app } = setup();
      expect((await post(app, '/invoices/drafts/3/approve/1/7')).status).to.equal(409);
      expect(status(db, 3)).to.equal('discarded');
      expect((await post(app, '/invoices/drafts/99/approve/1/7')).status).to.equal(404);
   });

   it('rejects a malformed draft id (400)', async () => {
      const res = await post(setup().app, '/invoices/drafts/abc/approve/1/7');
      expect(res.status).to.equal(400);
      expect(res.body.message).to.equal('A positive record ID is required.');
   });

   it('a selected business must match the draft; no scope uses the draft\'s own business', async () => {
      const { db, app } = setup();
      expect((await post(app, '/invoices/drafts/4/approve/1/7?entityId=3')).status).to.equal(404);
      expect(status(db, 4)).to.equal('prepared');
      expect((await post(app, '/invoices/drafts/4/approve/1/7?entityId=4')).status).to.equal(200);
      expect(status(db, 4)).to.equal('approved');
   });

   it('only an admin may approve; a manager may not', async () => {
      const { db, app } = setup('Manager');
      expect((await post(app, '/invoices/drafts/1/approve/1/7')).status).to.equal(403);
      expect(status(db, 1)).to.equal('prepared');
   });

   it('send refuses a discarded draft and records the refusal', async () => {
      const { db, app } = setup();
      await ok(post(app, '/invoices/drafts/1/discard/1/7', { body: { reason: 'Prepared in error' } }));
      const res = await post(app, '/invoices/drafts/send/1/7', { headers: { 'Idempotency-Key': '10000000-0000-4000-8000-000000000002' },
         body: { draftIds: [1], entityId: 3 } });
      expect(res.status).to.equal(409);
      expect(res.body.drafts[0]).to.include({ draftId: 1, status: 'refused', message: 'Draft was discarded.' });
      expect(res.body.drafts[0].invoiceId).to.equal(undefined);
      expect(status(db, 1)).to.equal('discarded');
   });
});

// Approve through the router, then send the same draft through the real send state machine
// and the real frozen helpers (membership hashes, ledger fingerprint, approval preview).
// Only external I/O is replaced: pricing queries (they report the current transaction rows and
// ledger fingerprint), PDF rendering, the invoice insert and letterhead.
describe('statement draft send after approve (route level)', () => {
   beforeEach(stubAuth);
   afterEach(restoreAuth);
   const root = '../../../src/endpoints/invoice/';
   const today = '2026-12-04';
   const key = '10000000-0000-4000-8000-000000000003';
   const header = { 'Idempotency-Key': key };
   function isolated(entry, substitutes) {
      const pathname = require.resolve(entry), original = require.cache[pathname], restore = [];
      try {
         for (const [name, replacement] of Object.entries(substitutes)) {
            const p = require.resolve(name);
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

   // The statement as the pricing engine returns it. The approval copy stored on the draft is
   // built from it with the real frozen.printable, as create() does.
   const detail = {
      customer_id: 5, billingDate: today, workThroughDate: '2026-11-30', dueDate: '2026-12-19', invoiceNumber: 'INV-2026-00001', invoiceTotal: 120,
      accountBillingInformation: { account_name: 'Acme Billing' }, customerContactInformation: { display_name: 'Client Co' },
      transactions: { transactionsTotal: 120, transactionRecords: [{ jobID: 1, jobDescription: 'Consulting', jobTotal: 120 }],
         allTransactionRecords: [{ transaction_id: 1, is_transaction_billable: true }] },
      payments: { paymentTotal: 0, paymentsReceivedTotal: 0, paymentRecords: [] },
      writeOffs: { writeOffTotal: 0, writeOffsListedTotal: 0, writeOffRecords: [] },
      outstandingInvoices: { outstandingInvoiceTotal: 0, outstandingInvoiceRecords: [] },
      retainers: { retainerTotal: 0, retainerRecords: [], events: [] },
      receiptSummary: []
   };
   const fingerprint = Array.from({ length: 12 }, (_, i) => `fp${i}`).join('/');
   const lineHash = 'hash-of-transaction-1';

   // `world` is what the stubbed external reads currently report; the counters record issuance.
   const newWorld = () => ({ workHash: lineHash, fingerprint, fetches: [], prepared: 0, commits: 0 });
   const loadRouter = world => isolated(root + 'statementDrafts/router', {
      [root + 'statementDrafts/service']: isolated(root + 'statementDrafts/service', {
         [root + 'billingDate']: { billingDateToday: () => today },
         [root + '../billingEntities/entities-service']: { lockAccount: async () => {} },
         [root + '../billingEntities/invoice-entity']: { letterhead: async () => ({ account_id: 1, account_company_logo: null, entity_letterhead: { is_default: true } }) },
         [root + '../account/account-service']: { getAccount: async () => [{}] },
         [root + '../timesheets/internal-customers']: { loadInternalCustomerIds: async () => new Set() },
         [root + '../recurringCustomer/recurring-billing']: { assertReady: async () => {} },
         [root + 'invoice-service']: { getParentsOnDate: async () => [], getLedgerFingerprint: async () => ({ 5: world.fingerprint }) },
         [root + 'createInvoice/createInvoiceQueries']: { fetchStatementInputs: async (trx, selected, accountId, options) => {
            world.fetches.push(options);
            return { invoiceQueryData: { customerTransactions: { 5: [{ transaction_id: 1, work_hash: world.workHash, recurring_occurrence_id: null, occurrence_hash: null }] } },
               lastWorkThrough: null };
         } },
         [root + 'createInvoice/invoiceCalculations/calculateInvoices']: { calculateInvoices: () => [{ ...detail }] },
         [root + 'createInvoice/addDetailToInvoice/addInvoiceDetail']: { addInvoiceDetails: async () => [structuredClone(detail)], loadCompanyLogo: async () => Buffer.alloc(0) },
         [root + '../../utils/createAndSavePDFs']: { createPDFInvoices: async () => [{ buffer: Buffer.from('%PDF') }] },
         [root + 'invoiceDataInsertions/dataInsertionOrchestrator']: { prepareInsertion: async () => {
            world.prepared += 1;
            return async () => { world.commits += 1; return [{ customer_invoice_id: 500 + world.commits }]; };
         } }
      })
   });
   const setup = () => {
      session.role = 'Super Admin';
      const world = newWorld();
      const db = buildStubDb({
         statement_drafts: [{ account_id: 1, draft_id: 1, customer_id: 5, billing_entity_id: 3, status: 'prepared', work_through_date: '2026-11-30',
            transaction_ids: [1], occurrence_ids: [], ledger_fingerprint: fingerprint, sent_invoice_id: null,
            totals: { preview: frozen.printable(detail), lines: { 1: [lineHash, null, null] }, logoKey: null, defaultLogo: true } }],
         'public.billing_entities': [{ account_id: 1, billing_entity_id: 3, name: 'Main', active: true, is_default: true }],
         customers: [{ account_id: 1, customer_id: 5 }], financial_requests: [], client_integrity_flags: [], customer_invoices: []
      }, sql => (sql.startsWith('SELECT now()::') ? { rows: [{ ts: today }] } : undefined));
      const app = express();
      app.set('db', db);
      app.use(express.json({ limit: '1mb' }));
      app.use((req, res, next) => { req.user = { user_id: 7, account_id: 1, access_level: 'Super Admin' }; next(); });
      app.use('/invoices/drafts', entityContext.middleware, loadRouter(world));
      return { db, app, world };
   };
   const send = app => post(app, '/invoices/drafts/send/1/7', { headers: header, body: { draftIds: [1], entityId: 3 } });

   it('an approved draft passes the real frozen checks, is sent (200) and stored as sent with the invoice id', async () => {
      const { db, app, world } = setup();
      await ok(post(app, '/invoices/drafts/1/approve/1/7'));
      expect(db._store.statement_drafts[0].status).to.equal('approved');
      const res = await send(app);
      expect(res.status).to.equal(200);
      expect(res.body.drafts[0]).to.include({ draftId: 1, status: 'sent', invoiceId: 501 });
      expect(db._store.statement_drafts[0]).to.include({ status: 'sent', sent_invoice_id: 501 });
      expect(db._store.financial_requests).to.have.length(2); // the reservation and the per-draft outcome
      // The frozen check read the draft's own membership with hashes, in the snapshot and again under the lock.
      expect(world.fetches).to.have.length(2);
      for (const options of world.fetches) {
         expect(options.freezeHashes).to.equal(true);
         expect(options.allowList).to.deep.equal({ transactionIds: [1], occurrenceIds: [] });
      }
      expect(world.commits).to.equal(1);
   });

   it('replaying the same Idempotency-Key returns the recorded result and issues exactly one invoice', async () => {
      const { db, app, world } = setup();
      await ok(post(app, '/invoices/drafts/1/approve/1/7'));
      const first = await send(app);
      expect(first.status).to.equal(200);
      const again = await send(app);
      expect(again.status).to.equal(first.status);
      expect(again.body).to.deep.equal(first.body);
      expect(world.prepared).to.equal(1);
      expect(world.commits).to.equal(1);
      expect(db._store.statement_drafts[0]).to.include({ status: 'sent', sent_invoice_id: 501 });
      expect(db._store.financial_requests).to.have.length(2);
   });

   it('a transaction edited after approval is refused by the real frozen check and nothing is issued', async () => {
      const { db, app, world } = setup();
      await ok(post(app, '/invoices/drafts/1/approve/1/7'));
      world.workHash = 'hash-after-edit';
      const res = await send(app);
      expect(res.status).to.equal(409);
      expect(res.body.drafts[0]).to.include({ draftId: 1, status: 'refused', message: 'Draft inputs changed. Discard and prepare it again.' });
      expect(res.body.drafts[0].changed).to.deep.equal([{ transactionId: 1, change: 'edited' }]);
      expect(world.commits).to.equal(0);
      expect(db._store.statement_drafts[0]).to.include({ status: 'approved', sent_invoice_id: null });
   });

   it('a changed ledger fingerprint after approval is refused and nothing is issued', async () => {
      const { db, app, world } = setup();
      await ok(post(app, '/invoices/drafts/1/approve/1/7'));
      world.fingerprint = fingerprint.replace('fp0', 'other');
      const res = await send(app);
      expect(res.status).to.equal(409);
      expect(res.body.drafts[0]).to.include({ status: 'refused' });
      expect(res.body.drafts[0].changed).to.deep.equal([{ category: 'payments' }]);
      expect(world.commits).to.equal(0);
      expect(db._store.statement_drafts[0].status).to.equal('approved');
   });
});
