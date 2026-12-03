const assert = require('assert').strict;
const router = require('../../../src/endpoints/workDescriptions/workDescriptions-router');
const service = require('../../../src/endpoints/workDescriptions/workDescriptions-service');
const { errorHandler } = require('../../../src/serverResponses/errors');

// Dispatch the mounted Express route with an already parsed body. No listener
// or database connection is required to exercise validation and persistence.
function dispatch(method, estimatedTime) {
   const route = router.stack.find(layer => layer.route?.methods[method]).route;
   const req = { method: method.toUpperCase(), _body: true, headers: {}, params: { accountID: '3', userID: '8' },
      app: { get: () => ({}) }, user: { user_id: 8 }, body: { workDescription: estimatedTime === undefined ? {} : { estimatedTime } } };
   return new Promise((resolve, reject) => {
      const res = {
         statusCode: 200,
         status(code) { this.statusCode = code; return this; },
         send(body) { resolve({ status: this.statusCode, body }); }
      };
      route.dispatch(req, res, err => err ? errorHandler(err, req, res, reject) : reject(new Error('No response')));
   });
}

describe('work description estimated hours', () => {
   for (const [method, writer] of [['post', 'createWorkDescription'], ['put', 'updateWorkDescription']]) {
      describe(method.toUpperCase(), () => {
         const originalWrite = service[writer];
         const originalRead = service.getActiveWorkDescriptions;
         let written;
         beforeEach(() => {
            written = [];
            service[writer] = async (db, row) => { written.push(row.estimated_time); return 1; };
            service.getActiveWorkDescriptions = async () => [];
         });
         afterEach(() => {
            service[writer] = originalWrite;
            service.getActiveWorkDescriptions = originalRead;
         });
         for (const value of [0.5, '2.00000000000000001', -1, 'abc', undefined, false, [2], '0x10', '1e3']) {
            it(`rejects ${JSON.stringify(value)} before writing`, async () => {
               const { status, body } = await dispatch(method, value);
               assert.equal(status, 400);
               assert.equal(body.status, 400);
               assert.equal(body.message, [0.5, '2.00000000000000001'].includes(value) ? 'Estimated time must be a whole number of hours' :
                  'Estimated time must be a non-negative number of hours');
               assert.deepEqual(written, []);
            });
         }
         it('refuses int4 overflow before writing', async () => {
            const { status, body } = await dispatch(method, 2147483648);
            assert.equal(status, 400);
            assert.equal(body.message, 'Estimated time must be at most 2147483647 hours');
            assert.deepEqual(written, []);
         });
         for (const value of [2, 0, '2', '', null, 2147483647]) {
            it(`persists ${JSON.stringify(value)} as an integer`, async () => {
               const { status, body } = await dispatch(method, value);
               assert.equal(status, 200);
               assert.equal(body.committed, true);
               assert.deepEqual(written, [Number(value)]);
            });
         }
         it('maps a rejected database write to an HTTP conflict', async () => {
            const { DatabaseError } = require('pg-protocol');
            const error = Object.assign(new DatabaseError('insert into "private_table" - duplicate key value violates unique constraint "private_constraint"', 120, 'error'), {
               severity: 'ERROR', code: '23505', table: 'private_table', column: 'private_column',
               constraint: 'private_constraint', detail: 'Key (private_column)=(example) already exists.'
            });
            service[writer] = async () => { throw error; };
            const originalLog = console.error;
            console.error = logged => assert.equal(logged, error);
            try {
               const { status, body } = await dispatch(method, 2);
               assert.equal(status, 409);
               assert.deepEqual(body, { status, message: 'A record with these values already exists.' });
            } finally {
               console.error = originalLog;
            }
         });
      });
   }
});
