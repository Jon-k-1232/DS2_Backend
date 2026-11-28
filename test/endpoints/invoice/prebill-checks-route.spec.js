'use strict';
// Create invoices: the pre-bill "checks" on the GET route (shape on both row representations, an explicit
// unavailable status), and the integrity-flag guard of the CSV/finalize snapshot. Dummy data, stub database.
const express = require('express');
const request = require('supertest');
const { buildStubDb, caught } = require('../billingReview/_stubDb');
const explainService = require('../../../src/endpoints/accountAudit/explain/explain-service');
const { readBillingSnapshot } = require('../../../src/endpoints/invoice/createInvoice/billingSnapshot');

const root = '../../../src/endpoints/invoice/';
// Load every dependency of the router once, so the substitutes below reach ONLY the router's own requires.
const realRouter = require(root + 'invoice-router');
const REFUSAL = 'Integrity check failed: three_view_drift. Open Explain this account to fix, or an admin can acknowledge with a reason.';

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
function serve(router, method, routePath, db) {
   const layer = router.stack.find(l => l.route && l.route.path === routePath && l.route.methods[method]);
   expect(layer, `${method} ${routePath} is registered`).to.not.equal(undefined);
   const handler = layer.route.stack[layer.route.stack.length - 1].handle;
   const app = express();
   app.set('db', db);
   app[method](routePath, (req, res, next) => { req.user = { user_id: 3, account_id: 9001, access_level: 'admin' }; next(); }, express.json(), handler);
   return app;
}
const quiet = async fn => {
   const warn = console.warn, error = console.error;
   console.warn = () => {}; console.error = () => {};
   try { return await fn(); } finally { console.warn = warn; console.error = error; }
};

describe('Create invoices: checks on the AccountsWithBalance rows', () => {
   const GET = '/createInvoice/AccountsWithBalance/:accountID/:invoiceID';
   const original = explainService.preBillChecks;
   afterEach(() => { explainService.preBillChecks = original; });

   // Two listed clients in one business. Client 7 already shows an open draft and two late entries on its own row.
   const listed = [
      { customer_id: 7, billing_entity_id: 1, display_name: 'Dummy A', lastWorkThrough: '2026-10-31', lateCount: 2, lateAmount: 80, lateOldestDate: '2026-10-02', lateAlert: false, openDraftId: 12 },
      { customer_id: 8, billing_entity_id: 1, display_name: 'Dummy B', lastWorkThrough: '2026-10-31', lateCount: 0, lateAmount: 0, lateOldestDate: null, lateAlert: false, openDraftId: null }
   ];
   const router = () => isolated(root + 'invoice-router', {
      [root + 'invoiceEligibility/invoiceEligibility']: { findCustomersNeedingInvoices: async () => listed.map(r => ({ ...r })) },
      [root + '../timesheets/internal-customers']: { loadInternalCustomerIds: async () => new Set() },
      [root + 'lateWork']: { attachLateWork: async (db, accountId, rows) => rows },
      [root + 'createInvoice/createInvoiceQueries']: { fetchInitialQueryItems: async () => ({}) },
      [root + 'createInvoice/invoiceCalculations/calculateInvoices']: { calculateInvoices: rows => rows.map(r => ({ customer_id: r.customer_id, invoiceTotal: 100,
         heldCreditAvailable: 0, heldCreditApplied: 0, preCreditInvoiceTotal: 100 })) }
   });
   const get = async () => {
      const app = serve(router(), 'get', GET, buildStubDb({}));
      return quiet(() => request(app).get('/createInvoice/AccountsWithBalance/9001/3'));
   };
   const checksOf = rows => Object.fromEntries(rows.map(r => [r.customer_id, r.checks]));

   it('returns { count, codes, status } on the raw rows AND on every grid row, and the grid has a checks column', async () => {
      const calls = [];
      explainService.preBillChecks = async (db, accountId, rows, options) => { calls.push({ accountId, ids: rows.map(r => r.customer_id), period: options.period });
         return new Map([['7:1', { count: 2, codes: ['wrong_business_job', 'late_work'] }]]); };
      const res = await get();
      expect(res.status).to.equal(200);
      const data = res.body.outstandingBalanceList.activeOutstandingBalancesData;
      const expected = { 7: { count: 2, codes: ['wrong_business_job', 'late_work'], status: 'ok' }, 8: { count: 0, codes: [], status: 'ok' } };
      expect(checksOf(data.activeOutstandingBalances)).to.deep.equal(expected);
      expect(checksOf(data.grid.rows), 'the grid allowlist keeps the chip data').to.deep.equal(expected);
      expect(data.grid.columns.map(c => c.field)).to.include('checks');
      // One set-based call for every listed client, not one per row.
      expect(calls).to.have.length(1);
      expect(calls[0].ids).to.deep.equal([7, 8]);
      expect(calls[0].period).to.have.property('workThroughDate');
   });

   it('says "unavailable" when the detectors cannot run, never a clean zero, and keeps the warnings its own rows prove', async () => {
      explainService.preBillChecks = async () => { throw new Error('detector query failed'); };
      const res = await get();
      expect(res.status, 'the grid still loads; this is a warning, never a block').to.equal(200);
      const data = res.body.outstandingBalanceList.activeOutstandingBalancesData;
      const expected = { 7: { count: 2, codes: ['open_draft', 'late_work'], status: 'unavailable' }, 8: { count: 0, codes: [], status: 'unavailable' } };
      expect(checksOf(data.activeOutstandingBalances)).to.deep.equal(expected);
      expect(checksOf(data.grid.rows)).to.deep.equal(expected);
   });
});

describe('Create invoices: an integrity flag committed after the first lookup is seen by the snapshot that prices the run', () => {
   const CREATE = '/createInvoice/:accountID/:userID';
   const flag = { flag_id: 1, account_id: 9001, billing_entity_id: 1, customer_id: 7, code: 'three_view_drift', detail: '{}' };
   const body = { invoiceConfiguration: { invoicesToCreate: [{ customer_id: 7 }], invoiceCreationSettings: { isCsvOnly: true } } };

   it('CSV: the flag lands between the preliminary lookup and the snapshot, and the export is refused with 409', async () => {
      const seen = { lookupsBeforeFlag: null };
      const db = buildStubDb({
         accounts: [{ account_id: 9001, account_name: 'Dummy Firm' }],
         customers: [{ customer_id: 7, account_id: 9001, display_name: 'Dummy Client', business_name: null }],
         timesheet_entries: [], client_integrity_flags: []
      }, sql => {
         if (/SET TRANSACTION ISOLATION LEVEL/.test(sql)) { // the snapshot starts: the guard's check commits a flag right now
            seen.lookupsBeforeFlag = db._calls.queries.filter(q => q.table === 'client_integrity_flags').length;
            db._store.client_integrity_flags.push({ ...flag });
            return { rows: [] };
         }
         if (/SELECT now\(\)::timestamp::text AS ts/.test(sql)) return { rows: [{ ts: '2026-11-28 10:00:00' }] };
         return undefined;
      });
      expect(db._store.client_integrity_flags).to.have.length(0);
      const app = serve(realRouter, 'post', CREATE, db);
      const res = await quiet(() => request(app).post('/createInvoice/9001/3').send(body));
      expect(seen.lookupsBeforeFlag, 'the request looked for flags BEFORE the snapshot and found none').to.be.greaterThan(0);
      expect(res.status).to.equal(409);
      expect(res.body).to.include({ status: 409, code: 'INTEGRITY_FLAG_OPEN', message: REFUSAL });
      expect(res.body.customerIds).to.deep.equal([7]);
   });

   it('readBillingSnapshot refuses inside its own read-only snapshot, before it fingerprints or prices anything', async () => {
      const db = buildStubDb({ client_integrity_flags: [{ ...flag }], statement_drafts: [] },
         sql => (/SELECT now\(\)::timestamp::text AS ts/.test(sql) ? { rows: [{ ts: '2026-11-28 10:00:00' }] } : undefined));
      const error = await caught(readBillingSnapshot(db, { accountID: 9001, invoicesToCreateMap: { 7: { customer_id: 7 } }, guardOpen: true }));
      expect(error).to.include({ statusCode: 409, code: 'INTEGRITY_FLAG_OPEN', message: REFUSAL });
      expect(error.customerIds).to.deep.equal([7]);
   });

   it('does not stop a preview (guardOpen is off) or a client with no open flag', async () => {
      const other = { ...flag, customer_id: 8 };
      for (const [guardOpen, flags] of [[false, [flag]], [true, [other]], [true, [{ ...flag, resolved_at: new Date(), resolution_reason: 'Reviewed' }]]]) {
         const db = buildStubDb({ client_integrity_flags: flags, statement_drafts: [] },
            sql => (/SELECT now\(\)::timestamp::text AS ts/.test(sql) ? { rows: [{ ts: '2026-11-28 10:00:00' }] } : undefined));
         const error = await caught(readBillingSnapshot(db, { accountID: 9001, invoicesToCreateMap: { 7: { customer_id: 7 } }, guardOpen }));
         // It gets past the guard and fails later, in pricing, which this stub does not model: anything but the flag refusal proves it.
         expect(error && error.code, JSON.stringify({ guardOpen })).to.not.equal('INTEGRITY_FLAG_OPEN');
      }
   });
});
