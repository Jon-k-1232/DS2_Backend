'use strict';

const assert = require('node:assert/strict');
const rows = require('../../docs/platform/api-inventory.json');
const { requestFor, initialFixtures, protectedByRole, missingId } = require('../../scripts/api-matrix/cases');
const { target, invalidCases, resourcePath, diagnose, hasDiagnosticLeak, excerpt,
   missingFixtures, moneyScenario, moneyCheck } = require('../../scripts/api-matrix/run');

const route = (method, path) => {
   const row = rows.find(r => r.method === method && r.path === path);
   assert.ok(row, method + ' ' + path);
   return row;
};
const fixtures = { ...initialFixtures(), entityID: 41, foreignEntityID: 42 };
const variants = (r, spec) => new Map([...invalidCases(r, spec, fixtures)].map(([label, variant]) => [label, variant]));
const json = (status, data) => ({ status, data, raw: JSON.stringify(data), type: 'application/json' });

describe('API matrix runner (offline)', function () {
   it('initializes the audit activation row before loading business fixtures from a schema-only dump', () => {
      const launcher = require('fs').readFileSync(require.resolve('../../scripts/api-matrix/local.sh'), 'utf8');
      const activation = launcher.search(/pg psql [^\n]*INSERT INTO audit_policy \(singleton\) VALUES \(true\)/);
      assert.ok(activation >= 0 && activation < launcher.indexOf('for seed in '));
   });

   it('configures expiring sessions and checks the documented sign-in and renewal outcomes', () => {
      const launcher = require('fs').readFileSync(require.resolve('../../scripts/api-matrix/local.sh'), 'utf8');
      assert.match(launcher, /\bJWT_EXPIRATION=[1-9]\d*[smhd]\b/);
      const login = route('POST', '/auth/google');
      const spec = requestFor(login, fixtures);
      assert.equal(spec.expected || '2xx', '2xx');
      const expected = new Map([...invalidCases(login, spec, fixtures)].map(([name, , status]) => [name, status]));
      assert.equal(expected.get('missing credential'), 400);
      assert.equal(expected.get('unrecognized fixture credential'), 401);
      const renew = route('POST', '/auth/renew');
      assert.ok(renew.auth.includes('requireAuth'));
      assert.equal(requestFor(renew, fixtures).expected || '2xx', '2xx');
   });

   it('accepts the default origin and the launcher private database', function () {
      assert.equal(target({}).origin, 'http://127.0.0.1:8003');
      assert.equal(target({ API_BASE: 'http://127.0.0.1:8123/', PGHOST: '/tmp/ds2-api-matrix.ABC123',
         DATABASE_NAME: 'ds2_matrix', MATRIX_FOREIGN_ACCOUNT_ID: '9002' }).port, '8123');
   });

   it('refuses production, account 1, ambiguous connection settings and deceptive loopback URLs', function () {
      const refused = [
         { NODE_ENV: ' Production ' }, { MATRIX_ACCOUNT_ID: '1' }, { MATRIX_FOREIGN_ACCOUNT_ID: '1' },
         { MATRIX_FOREIGN_ACCOUNT_ID: '9001' }, { DATABASE_NAME: 'ds2_prod' }, { PGDATABASE: 'ds2_prod_copy' },
         { DB_DEV_HOST: 'db.example.test' }, { DB_PROD_HOST: 'db.example.test', DB_DEV_HOST: 'localhost' },
         { PGHOST: '/var/run/postgresql' }, { PGHOSTADDR: '192.0.2.1' }, { PGSERVICE: 'remote' },
         { DATABASE_URL: 'postgres://db.example.test/test' }, { DS2_ENV_FILE: 'unopened-file' }
      ];
      for (const value of ['https://127.0.0.1', 'http://127.0.0.1.example.test', 'http://127.0.0.1@example.test',
         'http://example.test@127.0.0.1', 'http://127.0.0.1/path', 'http://127.0.0.1?target=prod',
         'http://127.0.0.1:99999', '//localhost', 'http://2130706433']) refused.push({ API_BASE: value });
      for (const env of refused) assert.throws(() => target(env), undefined, JSON.stringify(env));
   });

   it('changes one input at a time and keeps the original happy fixture intact', function () {
      const r = route('POST', '/transactions/createTransaction/:accountID/:userID');
      const spec = requestFor(r, fixtures);
      const before = structuredClone(spec);
      const cases = variants(r, spec);
      const tx = label => cases.get(label).body.transaction;
      assert.equal(cases.get('missing transaction').body.transaction, undefined);
      assert.equal(tx('wrong type in transaction.customerID').customerID, 'not-a-number');
      assert.equal(tx('fractional integer in transaction.customerID').customerID, 2.5);
      assert.equal(tx('nonexistent ID in transaction.customerID').customerID, missingId);
      assert.equal(tx('other-account ID in transaction.customerID').customerID, 900211);
      assert.equal(tx('negative money in transaction.unitCost').unitCost, -0.01);
      assert.equal(tx('bad calendar date in transaction.transactionDate').transactionDate, '2026-02-31');
      assert.equal(tx('7 minutes rounded down to 6').quantity, 0.1);
      assert.equal(cases.get('other fixture account in URL').params.accountID, 9002);
      assert.equal(cases.get('other-account ID in entityId').body.entityId, fixtures.foreignEntityID);
      assert.deepEqual(spec, before);
      const customer = route('POST', '/customer/createCustomer/:accountID/:userID');
      assert.ok(variants(customer, requestFor(customer, fixtures)).get('oversize text in customer.customerName').body.customer.customerName.length > 4096);
   });

   it('uses inventory guards and real path parameters, and identifies missing prerequisites', function () {
      const r = route('GET', '/billing-entities/:entityID');
      const spec = requestFor(r, fixtures);
      assert.ok(protectedByRole(r));
      assert.ok(!protectedByRole(route('GET', '/healthz')));
      assert.equal(resourcePath(r, variants(r, spec).get('other-account entityID')), '/billing-entities/42');
      const receipt = route('GET', '/payments/receipts/:receiptID');
      assert.deepEqual(missingFixtures(receipt, requestFor(receipt, fixtures)), ['receiptID']);
      assert.throws(() => resourcePath(receipt, requestFor(receipt, fixtures)), /Missing path fixture/);
   });

   it('detects nested SQL, Postgres diagnostics and stack frames before truncation', function () {
      for (const detail of ['select "customer_id" from "customers"', 'select id, name from customers',
         'select * from customers', 'select distinct id from public.customers', 'select id from public.customers',
         'select customers.id from customers', 'select id from customers where active', 'select id from customers;',
         'select id from customers join accounts using (id)', 'select id from customers order by id',
         'select id from customers limit 1', 'select id from customers c where c.id = $1',
         'select id from customers as c offset 2', 'select id from customers left join accounts using (id)',
         'select\tid from customers\r\nwhere active', 'select id from customers having count(*) > 1',
         'select id from customers union select id from accounts',
         'update "customers" set "name" = $1', 'at save (/app/file.js:2:5)', 'at /app/file.mjs:2:5',
         'duplicate key value violates unique constraint', 'invalid input syntax for type integer',
         'date/time field value out of range', 'value is out of range for type smallint', 'numeric field overflow',
         'division by zero', 'new row violates check constraint', 'permission denied for table customers',
         'permission denied for relation customers',
         'relation "customers" does not exist', { code: '23505' }, { stack: 'at save (/app/file.js:2:5)' }]) {
         const reply = json(400, { message: 'Invalid customer.', nested: { padding: 'x'.repeat(4000), detail } });
         assert.ok(hasDiagnosticLeak(reply.raw), JSON.stringify(detail));
         assert.ok(diagnose(reply, '4xx').some(p => p.includes('SQL')));
      }
      assert.ok(diagnose(json(200, { detail: { stack: 'trace' } }), '2xx').some(p => p.includes('stack')));
      assert.deepEqual(diagnose(json(200, { customer_id: 123 }), '2xx'), []);
   });

   it('accepts friendly selection instructions and timestamps', function () {
      for (const message of ['Select a customer from the list.', 'Select a date from 2025 onward',
         'Select one item from this list', 'Select dates from this list', 'Select one from options',
         "Select Pat's account from the list", 'Select one, or choose from options',
         'Locked at 2026-12-03T10:30:00Z', 'Locked at 10:30:00']) {
         assert.deepEqual(diagnose(json(400, { message }), '4xx'), [], message);
      }
   });

   it('requires a friendly 4xx and catches masked failures and unexpected success', function () {
      for (const reply of [json(400, {}), json(422, { message: '' }), json(200, { status: 500 }),
         json(500, { message: 'Please retry.' }), json(200, { status: 200 }), json(429, { message: 'Try again.' })]) {
         assert.ok(diagnose(reply, '4xx').length);
      }
      assert.deepEqual(diagnose(json(403, { error: 'Access denied.' }), 403), []);
      const redacted = excerpt('Customer Pat Example (pat@example.test) missing. '.repeat(40));
      assert.ok(redacted.includes('customer') && redacted.length <= 200);
      assert.doesNotMatch(redacted, /pat|example|@/i);
   });

   it('checks signed amounts even when the API returns success', function () {
      const r = route('POST', '/payments/createPayment/:accountID/:userID');
      const spec = requestFor(r, { ...fixtures, paymentInvoiceID: 56 });
      assert.equal(moneyCheck(r, spec, { changed: { payments: [{ payment_amount: '-5.00' }] } }), undefined);
      assert.ok(moneyCheck(r, spec, { changed: { payments: [{ payment_amount: '5.00' }] } }));
   });

   it('expects the reversal to return the full payment fixture amount with a positive sign', function () {
      const f = { ...fixtures, paymentAmount: 12.75, paymentInvoiceID: 56, paymentID: 57 };
      const create = route('POST', '/payments/createPayment/:accountID/:userID');
      const amount = requestFor(create, f).body.payment.unitCost;
      assert.equal(amount, f.paymentAmount);
      const reverse = route('POST', '/payments/reversePayment/:accountID/:userID');
      const spec = requestFor(reverse, f);
      const check = value => moneyCheck(reverse, spec, { changed: { payments: [{ payment_amount: value }] } });
      assert.equal(check(amount.toFixed(2)), undefined);
      assert.ok(check(-amount));
      assert.ok(check(5));
   });

   it('checks each receipt application when the aggregate looks correct', async function () {
      const obligations = [30000, 45000, 40000].map((openCents, i) => ({ obligation_id: i + 10, openCents }));
      const errors = [];
      let openReads = 0;
      const totals = [300, 750, 1150];
      const fakeCheck = async (r, label, spec, expected, role, oracle) => {
         let data;
         if (spec.body?.transaction) {
            const tx = spec.body.transaction;
            const qty = tx.minutes ? Math.ceil(tx.minutes / 6) / 10 : tx.quantity;
            data = { changed: { transactions: [{ quantity: qty, unit_cost: tx.unitCost, total_transaction: qty * tx.unitCost }] } };
         } else if (spec.body?.invoiceConfiguration) {
            data = { invoicesWithDetail: [{ invoiceTotal: totals.shift() }] };
         } else if (r.path === '/payments/open-obligations') {
            openReads++;
            data = { billedCents: 115000, obligations };
         } else {
            data = { applied: 1000, remainingCredit: 0,
               applications: obligations.map((o, i) => ({ obligation_id: o.obligation_id, amount: [250,450,300][i] })) };
         }
         const error = oracle(data);
         if (error) errors.push(error);
         return error ? null : { data };
      };
      await moneyScenario({ ...fixtures }, fakeCheck, () => assert.fail('unexpected fixture gap'));
      assert.equal(openReads, 1);
      assert.deepEqual(totals, []);
      assert.equal(errors.length, 1);
      assert.match(errors[0], /oldest-first/);
   });
});
