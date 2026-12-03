'use strict';

const assert = require('node:assert/strict');
const account = require('../../src/endpoints/account/account-router');
const audit = require('../../src/endpoints/accountAudit/account-audit-router');
const customer = require('../../src/endpoints/customer/customer-router');
const analytics = require('../../src/endpoints/analytics/analytics-router');
const analyticsService = require('../../src/endpoints/analytics/analytics-service');
const authentication = require('../../src/endpoints/auth/auth-router');
const auth = require('../../src/endpoints/auth/auth-service');
const { errorHandler } = require('../../src/serverResponses/errors');

// Dispatch parsed requests through the route's middleware without opening a socket.
const user = { email: 'fixture@example.test', user_id: 1, account_id: 1, access_level: 'Super Admin' };
function request(router, method, path, { db, body, query = {}, customerID = '7' } = {}) {
   const route = router.stack.find(layer => layer.route?.path === path && layer.route.methods[method]).route;
   const req = { method: method.toUpperCase(), _body: true, headers: {}, get: () => 'Bearer fixture',
      user, params: { accountID: '1', customerID, userID: '1' }, app: { get: () => db }, query, body };
   return new Promise((resolve, reject) => {
      const res = { statusCode: 200, status(code) { this.statusCode = code; return this; },
         cookie(name, value, options) { this.cookieOptions = { name, httpOnly: options.httpOnly }; },
         send(body) { resolve({ status: this.statusCode, body, ...(this.cookieOptions && { cookie: this.cookieOptions }) }); },
         json(body) { this.send(body); } };
      route.dispatch(req, res, err => err ? errorHandler(err, req, res, reject) : reject(Error('No response')));
   });
}

// Customer lookups must constrain both columns. Client 8 belongs to account 2.
function customersDb() {
   const db = table => {
      if (table === 'account_audits') return { where: () => ({ orderBy: () => [] }) };
      assert.equal(table, 'customers');
      const rows = [{ account_id: 1, customer_id: 7 }, { account_id: 2, customer_id: 8 }];
      const query = { select: () => query, forNoKeyUpdate: () => query,
         where({ account_id, customer_id }) {
            this.row = rows.find(r => r.account_id === Number(account_id) && r.customer_id === Number(customer_id));
            return query;
         },
         first() { return this.row; }
      };
      return query;
   };
   db.transaction = fn => fn(db);
   db.raw = sql => assert.match(sql, /^SET TRANSACTION/);
   return db;
}

async function refused(response, status) {
   const result = await response;
   assert.equal(result.status, status);
   assert.equal(typeof result.body.message, 'string');
   assert.ok(result.body.message.trim());
   if (result.body.status !== undefined) assert.equal(result.body.status, status);
}

describe('API matrix customer, analytics, account, audit and auth HTTP responses', () => {
   const originals = { ...auth };
   beforeEach(() => {
      auth.verifyJwt = () => ({ sub: 'fixture' });
      auth.getUserRoleByEmail = async () => user;
   });
   afterEach(() => Object.assign(auth, originals));

   for (const [router, method, path, key] of [
      [account, 'post', '/createAccount', 'account'], [account, 'put', '/updateAccount', 'account'],
      [customer, 'put', '/updateCustomer/:accountID/:userID', 'customer']
   ]) it(`${path} requires a nonempty ${key} object`, async () => {
      for (const value of [undefined, null, false, [], 'wrong', {}]) {
         await refused(request(router, method, path, { body: { [key]: value } }), 400);
      }
   });

   it('rejects fractional pagination before reading the customer list', async () => {
      for (const query of [{ page: '1.5' }, { limit: ['5'] }]) {
         await refused(request(customer, 'get', '/activeCustomers/:accountID/:userID', { query }), 400);
      }
   });

   const rate = { customerId: 7, agreedRate: 12.25, year: 2026 };
   const ratePath = '/rateAgreement/:accountID/:userID';
   it('requires a positive rate in whole cents and a valid year', async () => {
      for (const patch of [{ agreedRate: undefined }, { agreedRate: -1 }, { agreedRate: 'oops' },
         { agreedRate: true }, { agreedRate: [10] }, { agreedRate: 0.001 }, { year: [2026] }, { year: 1999 }]) {
         await refused(request(analytics, 'post', ratePath, { body: { ...rate, ...patch } }), 400);
      }
   });

   it('passes numeric form values to the rate-agreement service and returns the saved row', async () => {
      const save = analyticsService.upsertRateAgreement;
      try {
         analyticsService.upsertRateAgreement = async (db, accountId, values) => {
            assert.equal(Number(accountId), 1);
            assert.deepEqual(values, { ...rate, userId: 1, notes: undefined });
            return { rate_agreement_id: 5 };
         };
         const result = await request(analytics, 'post', ratePath, {
            body: { customerId: '7', agreedRate: '12.25', year: '2026' }
         });
         assert.equal(result.status, 200);
         assert.equal(result.body.agreement.rate_agreement_id, 5);
      } finally {
         analyticsService.upsertRateAgreement = save;
      }
   });

   const scopedRoutes = [
      ['update', value => request(customer, 'put', '/updateCustomer/:accountID/:userID', {
         db: customersDb(), body: { customer: { customerID: value, customerName: 'Fixture' } } })],
      ['delete', value => request(customer, 'delete', '/deleteCustomer/:customerID/:accountID/:userID', {
         db: customersDb(), customerID: String(value) })],
      ['statement', value => request(customer, 'get', '/statement/:accountID/:userID/:customerID', {
         db: customersDb(), customerID: String(value) })],
      ['audit list (both mounts)', value => request(audit, 'get', '/customer/:customerID/:accountID/:userID', {
         db: customersDb(), customerID: String(value) })],
      ['rate agreement', value => request(analytics, 'post', ratePath, { db: customersDb(), body: { ...rate, customerId: value } })]
   ];
   for (const [label, run] of scopedRoutes) {
      it(`${label} rejects malformed and fractional client IDs with 400`, async () => {
         for (const value of ['wrong', 1.5]) await refused(run(value), 400);
      });
      it(`${label} returns 404 for both an unknown client and another account's client`, async () => {
         for (const value of [99, 8]) await refused(run(value), 404);
      });
   }

   it('returns an empty audit history for an existing client', async () => {
      const result = await request(audit, 'get', '/customer/:customerID/:accountID/:userID', { db: customersDb() });
      assert.deepEqual(result, { status: 200, body: { status: 200, audits: [] } });
   });

   it('sets a session cookie on successful Google sign-in and authenticated renewal', async () => {
      auth.verifyGoogleIdToken = async () => ({ email: user.email });
      auth.getUserByEmail = async () => user;
      auth.insertLoginLog = async () => {};
      auth.createJwt = () => 'fixture';
      for (const path of ['/google', '/renew']) {
         const result = await request(authentication, 'post', path, { body: { credential: 'fixture' } });
         assert.equal(result.status, 200);
         assert.equal(result.body.status, 200);
         assert.deepEqual(result.cookie, { name: 'ds2_auth', httpOnly: true });
      }
   });

   it('returns friendly Google sign-in messages for missing, invalid and unprovisioned logins', async () => {
      auth.verifyGoogleIdToken = async () => { throw Error('private diagnostic'); };
      for (const body of [undefined, {}, { credential: [] }]) {
         await refused(request(authentication, 'post', '/google', { body }), 400);
      }
      const login = () => request(authentication, 'post', '/google', { body: { credential: 'fixture' } });
      const invalid = await login();
      assert.equal(invalid.status, 401);
      assert.equal(invalid.body.message, 'Invalid Google credential');
      auth.verifyGoogleIdToken = async () => ({ email: 'fixture@example.test' });
      auth.getUserByEmail = async () => null;
      await refused(login(), 403);
   });
});
