const { errorHandler } = require('../../../src/serverResponses/errors');
const customerRouter = require('../../../src/endpoints/customer/customer-router');
const customerService = require('../../../src/endpoints/customer/customer-service');
const sentInvoiceLocks = require('../../../src/endpoints/invoice/sentInvoiceLocks');
const { ruleError } = require('../../../src/endpoints/payments/ledger-helpers');
const { restoreDataTypesCustomersOnCreate, restoreDataTypesCustomersOnUpdate } = require('../../../src/endpoints/customer/customerObjects');

const NAME_MESSAGE = "Enter the client's name (first and last name, or company name).";

// Runs the final handler of a route against a fake req/res (auth middleware is bypassed).
const callRoute = async (path, method, req) => {
   const layer = customerRouter.stack.find(l => l.route && l.route.path === path && l.route.methods[method]);
   const handler = layer.route.stack[layer.route.stack.length - 1].handle;
   const res = { sent: null, send(body) { this.sent = body; return this; }, status() { return this; }, json(body) { return this.send(body); } };
   await handler(req, res, err => errorHandler(err, req, res));
   return res.sent;
};

// Minimal knex stand-in: per-table rows, chainable, awaitable, records every call.
const fakeDb = ({ customerExists = true, tables = {} } = {}) => {
   const calls = [];
   const trx = table => {
      calls.push(table);
      const rows = table === 'customers' ? (customerExists ? [{ customer_id: 7 }] : []) : (tables[table] || []);
      const q = {
         select: () => q, where: () => q, andWhere: () => q, whereNull: () => q, forNoKeyUpdate: () => q,
         first: async () => rows[0],
         del: async () => 1,
         then: (ok, bad) => Promise.resolve(rows).then(ok, bad)
      };
      return q;
   };
   const db = table => trx(table);
   db.transaction = fn => fn(trx);
   db.calls = calls;
   return db;
};

describe('client name validation', () => {
   it('requireClientName rejects blank, whitespace-only and missing display names with a 400', () => {
      for (const display_name of ['', '   ', '\t\n', null, undefined]) {
         let caught;
         try { customerService.requireClientName({ display_name }); } catch (e) { caught = e; }
         expect(caught, JSON.stringify(display_name)).to.exist;
         expect(caught.statusCode).to.equal(400);
         expect(caught.message).to.equal(NAME_MESSAGE);
      }
   });

   it('requireClientName accepts a person or a company name', () => {
      customerService.requireClientName({ display_name: 'Ada Lovelace' });
      customerService.requireClientName({ display_name: 'Analytical Engines LLC' });
   });

   it('a client with every name field blank maps to a blank display name', () => {
      const fields = restoreDataTypesCustomersOnCreate({ accountID: 1, customerName: '', customerBusinessName: '' });
      expect(() => customerService.requireClientName(fields)).to.throw(NAME_MESSAGE);
   });

   it('requireClientName rejects a non-string display name with a 400', () => {
      for (const display_name of [{}, { toString: () => 'Ada' }, ['Ada'], 42, true]) {
         let caught;
         try { customerService.requireClientName({ display_name }); } catch (e) { caught = e; }
         expect(caught, JSON.stringify(display_name)).to.exist;
         expect(caught.statusCode).to.equal(400);
      }
   });

   it('create mapper: a whitespace-only company name does not mask a valid personal name', () => {
      const fields = restoreDataTypesCustomersOnCreate({ accountID: 1, customerBusinessName: '   ', customerName: ' Ada Lovelace ' });
      expect(fields.display_name).to.equal('Ada Lovelace');
      customerService.requireClientName(fields);
   });

   it('update mapper: a whitespace-only company name does not mask a valid personal name', () => {
      const fields = restoreDataTypesCustomersOnUpdate({ customerID: 7, accountID: 1, customerBusinessName: '\t ', customerName: 'Ada Lovelace' });
      expect(fields.display_name).to.equal('Ada Lovelace');
      customerService.requireClientName(fields);
   });

   it('mappers prefer a non-blank company name, trimmed', () => {
      const body = { accountID: 1, customerID: 7, customerBusinessName: ' Analytical Engines LLC ', customerName: 'Ada Lovelace' };
      expect(restoreDataTypesCustomersOnCreate(body).display_name).to.equal('Analytical Engines LLC');
      expect(restoreDataTypesCustomersOnUpdate(body).display_name).to.equal('Analytical Engines LLC');
   });

   it('an object name is not turned into "[object Object]" by either mapper', () => {
      const body = { accountID: 1, customerID: 7, customerBusinessName: {}, customerName: {} };
      for (const fields of [restoreDataTypesCustomersOnCreate(body), restoreDataTypesCustomersOnUpdate(body)]) {
         expect(fields.display_name).to.equal(undefined);
         expect(() => customerService.requireClientName(fields)).to.throw(NAME_MESSAGE);
      }
   });

   it('createCustomer route answers status 400 for an object name and never touches the database', async () => {
      const db = fakeDb();
      const sent = await callRoute('/createCustomer/:accountID/:userID', 'post', {
         app: { get: () => db }, params: { accountID: '1', userID: '2' }, user: { user_id: 2 },
         body: { customer: { customerName: { first: 'Ada' }, customerBusinessName: '' } }
      });
      expect(sent).to.deep.equal({ message: NAME_MESSAGE, status: 400 });
      expect(db.calls).to.deep.equal([]);
   });

   it('updateCustomer route answers status 400 for an object name and never touches the database', async () => {
      const db = fakeDb();
      const sent = await callRoute('/updateCustomer/:accountID/:userID', 'put', {
         app: { get: () => db }, params: { accountID: '1', userID: '2' }, user: { user_id: 2 },
         body: { customer: { customerID: 7, customerName: { first: 'Ada' }, customerBusinessName: '   ' } }
      });
      expect(sent).to.deep.equal({ message: NAME_MESSAGE, status: 400 });
      expect(db.calls).to.deep.equal([]);
   });

   it('createCustomer route answers status 400 and never touches the database for a blank client', async () => {
      const db = fakeDb();
      const sent = await callRoute('/createCustomer/:accountID/:userID', 'post', {
         app: { get: () => db }, params: { accountID: '1', userID: '2' }, user: { user_id: 2 },
         body: { customer: { customerName: '   ', customerBusinessName: '' } }
      });
      expect(sent).to.deep.equal({ message: NAME_MESSAGE, status: 400 });
      expect(db.calls).to.deep.equal([]);
   });

   it('updateCustomer route answers status 400 when the edit would blank the name', async () => {
      const db = fakeDb();
      const sent = await callRoute('/updateCustomer/:accountID/:userID', 'put', {
         app: { get: () => db }, params: { accountID: '1', userID: '2' }, user: { user_id: 2 },
         body: { customer: { customerID: 7, customerName: '', customerBusinessName: ' ' } }
      });
      expect(sent).to.deep.equal({ message: NAME_MESSAGE, status: 400 });
      expect(db.calls).to.deep.equal([]);
   });
});

describe('deleteCustomer check order', () => {
   const original = sentInvoiceLocks.assertUnlocked;
   let lockChecks;
   beforeEach(() => {
      lockChecks = 0;
      sentInvoiceLocks.assertUnlocked = async () => {
         lockChecks += 1;
         throw new Error('locked: part of sent invoice INV-1');
      };
   });
   afterEach(() => { sentInvoiceLocks.assertUnlocked = original; });

   const remove = db => callRoute('/deleteCustomer/:customerID/:accountID/:userID', 'delete', {
      app: { get: () => db }, params: { customerID: '7', accountID: '1', userID: '2' }, body: {}
   });

   it('a client with a sent invoice is refused by the sent-invoice lock before the history message', async () => {
      sentInvoiceLocks.assertUnlocked = async () => {
         lockChecks += 1;
         throw ruleError('locked: part of sent invoice INV-1', 409);
      };
      const db = fakeDb({ tables: { customer_invoices: [{ customer_invoice_id: 3 }] } });
      const sent = await remove(db);
      expect(sent.status).to.equal(409);
      expect(sent.message).to.match(/locked: part of sent invoice INV-/);
      expect(lockChecks).to.equal(1);
   });

   it('a client with unlocked history gets the friendly disable message as a 409', async () => {
      sentInvoiceLocks.assertUnlocked = async () => { lockChecks += 1; };
      const db = fakeDb({ tables: { customer_jobs: [{ customer_job_id: 3 }] } });
      const sent = await remove(db);
      expect(sent.status).to.equal(409);
      expect(sent.message).to.match(/^Cannot delete client with associated jobs, .* Please disable client instead\.$/);
   });

   it('a client without history is deleted exactly as before', async () => {
      const db = fakeDb();
      const sent = await remove(db);
      expect(sent.status).to.equal(200);
      expect(db.calls.slice(-2)).to.deep.equal(['customer_information', 'customers']);
   });
});
