'use strict';
const Module = require('module');
const { createHash } = require('crypto');
const express = require('express');
const { buildStubDb } = require('./billingReview/_stubDb');
const entityContext = require('../../src/endpoints/billingEntities/entity-context');

// Substitute dependencies only for this module instance. Other specs keep the normal router.
function load(entry, overrides) {
   const filename = require.resolve(entry);
   const local = new Module(filename, module);
   const nativeRequire = Module.createRequire(filename);
   local.require = name => Object.hasOwn(overrides, name) ? overrides[name] : nativeRequire(name);
   local.load(filename);
   return local.exports;
}

// Drive the registered handler with an in-memory response, including asyncHandler routes.
function call(router, path, req, middleware = (req, res, next) => next()) {
   const route = router.stack.find(layer => layer.route?.path === path).route;
   const handler = route.stack[route.stack.length - 1].handle;
   return new Promise((resolve, reject) => {
      const res = {
         statusCode: 200,
         status(value) { this.statusCode = value; return this; },
         send(body) { resolve({ status: this.statusCode, body }); },
         json(body) { this.send(body); },
         type() { return this; },
         set() { return this; },
         attachment() { return this; },
         cookie() {}
      };
      const next = () => Promise.resolve(handler(req, res, reject)).catch(reject);
      Promise.resolve(middleware(req, res, next)).catch(reject);
   });
}

describe('Login audit IP', () => {
   it('logs the Express address with private and public entries before the trusted hop', async () => {
      let log;
      const router = load('../../src/endpoints/auth/auth-router', {
         './auth-service': {
            verifyGoogleIdToken: async () => ({ email: 'user@example.test' }),
            getUserByEmail: async () => ({ user_id: 3, account_id: 1 }),
            insertLoginLog: async (db, row) => { log = row; },
            createJwt: () => 'fixture'
         }
      });
      const app = express();
      app.set('trust proxy', 1);
      const req = Object.assign(Object.create(app.request), {
         body: { credential: 'fixture' },
         headers: { 'x-forwarded-for': '198.51.100.7, 192.168.1.2, 203.0.113.8' },
         socket: { remoteAddress: '127.0.0.1' }
      });
      expect((await call(router, '/google', req)).status).to.equal(200);
      expect(log).to.deep.equal({ account_id: 1, user_id: 3, login_ip: '203.0.113.8' });
   });
});

describe('Tracker upload attribution', () => {
   const employee = { user_id: 7, display_name: 'Tracker Owner', email: 'owner@example.test', is_user_active: true, access_level: 'employee' };
   const manager = { user_id: 3, display_name: 'Team Manager', email: 'manager@example.test', is_user_active: true, access_level: 'manager' };
   const upload = async (user, pathUser, query = {}) => {
      const trx = { commit() {}, rollback() {} };
      const router = load('../../src/endpoints/timeTracking/timeTracking-router', {
         '../user/user-service': { fetchUser: async (db, account, id) => [id === employee.user_id ? employee : manager] },
         '../account/account-service': { getAccount: async () => [{ storage_slug: 'fixture' }] },
         '../../timeTrackerValidation/notifications': { getAdminRecipients: async () => [], sendValidationSuccessEmail: async () => {} },
         '../../timeTrackerValidation/validateUploadedTracker': { validateUploadedTracker: async () => ({
            errors: [], metadata: { startDate: '2026-09-01', endDate: '2026-09-01' },
            entries: [{ date: '2026-09-01', duration: 1 }]
         }) },
         './trackerDuplicates': { lockTrackerUploads() {}, findTrackerDuplicates: async () => ({ toInsertIndexes: [0], duplicates: [] }) },
         './trackerOwners': { recordOwner() {} },
         '../../utils/s3': { putObject() {} },
         '../timesheets/timesheets-service': { insertTimesheetEntriesWithTransaction: async (trx, rows) => rows },
         '../timesheets/auto-ingest-runner': { _isAccountAllowed: () => false },
         '../timeTrackerStaff/timeTrackerStaff-service': { listActiveEmailsByAccount: async () => [] },
         '../../utils/email/sendSuccessEmail': async () => {}
      });
      return call(router, '/upload/:accountID/:userID', {
         app: { get: () => ({ transaction: async () => trx }) }, params: { accountID: '1', userID: String(pathUser) },
         headers: { 'x-file-name': 'fixture.xlsx' }, body: Buffer.from('fixture'), user, query
      });
   };

   it('retains the employee as owner and attributes the upload to the manager in the session', async () => {
      for (const [pathUser, query] of [[employee.user_id, {}], [manager.user_id, { ownerUserID: String(employee.user_id) }]]) {
         const { status, body } = await upload(manager, pathUser, query);
         expect(status).to.equal(201);
         expect(body.metadata).to.include({
            submittedForUserId: employee.user_id, submittedForDisplayName: employee.display_name, submittedForEmail: employee.email,
            submittedByUserId: manager.user_id, submittedByDisplayName: manager.display_name, submittedByEmail: manager.email
         });
         expect(body.storedKey).to.include('/user_7/');
      }
   });

   it('checks the session role when an owner addresses a manager in the URL', async () => {
      const result = await upload({ ...employee, access_level: 'owner' }, manager.user_id);
      expect(result.status).to.equal(403);
   });
});

describe('Invoice PDF business selection', () => {
   const key = 'firm/invoicing/invoice_images/issued.zip';
   const archive = Buffer.from('archived invoice');
   const ownership = { account_id: 1, billing_entity_id: 2, customer_id: 7 };
   const db = () => buildStubDb({
      'public.billing_entities': [
         { account_id: 1, billing_entity_id: 1, is_default: true },
         { account_id: 1, billing_entity_id: 2, is_default: false },
         { account_id: 9, billing_entity_id: 9 }
      ],
      customer_invoices: [{ ...ownership, customer_invoice_id: 4, invoice_file_location: key }],
      // The stub DB expects prejoined rows for the revision/issue join.
      invoice_revisions: [{ ...ownership, invoice_id: 4, revision: 1, artifact_key: key + '.rev' }],
      accounts: [{ account_id: 1, storage_slug: 'firm' }],
      statement_drafts: [{ ...ownership, draft_id: 5, totals: { preview: { logo_sha256: createHash('sha256').update('logo').digest('hex') } } }],
      audit_actions: []
   });
   const request = (db, entityId) => ({
      app: { get: () => db }, method: 'GET', path: '/invoices', originalUrl: '/invoices',
      user: { account_id: 1, user_id: 3, access_level: 'manager' }, params: { accountID: '1', draftId: '5' },
      query: entityId == null ? {} : { entityId }
   });

   it('checks the explicit business for originals and revisions before reading storage', async () => {
      const database = db(), reads = [];
      const router = load('../../src/endpoints/invoice/invoice-router', {
         '../../utils/s3': { getObject: async path => { reads.push(path); return { body: archive }; } }
      });
      const download = (fileLocation, entityId) => {
         const req = request(database, entityId);
         req.query.fileLocation = fileLocation;
         return call(router, '/downloadFile/:accountID/:userID', req, entityContext.middleware);
      };
      for (const file of [key, key + '.rev']) {
         for (const id of ['1', '9']) expect((await download(file, id)).status).to.equal(404);
      }
      expect((await download(key + '.orphan', '2')).status).to.equal(404);
      expect(reads).to.deep.equal([]);
      expect(database._store.audit_actions).to.be.empty;
      for (const file of [key, key + '.rev']) {
         expect((await download(file, '2')).body).to.deep.equal(archive);
      }
      expect((await download(key)).body).to.deep.equal(archive);
      expect((await download('firm/invoicing/draft_invoices/batch.zip', '2')).body).to.deep.equal(archive);
      expect(database._store.audit_actions.map(row => row.detail.revision)).to.deep.equal([null, 1, null]);
   });

   it('renders an approval copy only when the draft matches the selected business', async () => {
      const database = db();
      const service = load('../../src/endpoints/invoice/statementDrafts/service', {
         '../createInvoice/addDetailToInvoice/addInvoiceDetail': { loadCompanyLogo: async () => Buffer.from('logo') },
         '../../../utils/createAndSavePDFs': { createPDFInvoices: async () => [{ buffer: archive }] }
      });
      const router = load('../../src/endpoints/invoice/statementDrafts/router', { './service': service });
      const get = entityId => call(router, '/:draftId/pdf/:accountID/:userID', request(database, entityId), entityContext.middleware);
      for (const id of ['1', '9']) expect((await get(id)).status).to.equal(404);
      for (const id of ['2', undefined]) expect((await get(id)).body).to.deep.equal(archive);
   });
});
