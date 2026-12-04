const assert = require('assert').strict;
const { databaseFailure, errorHandler, sendLegacyReadError } = require('../../src/serverResponses/errors');

describe('database error responses', () => {
   let logged;
   const originalLog = console.error;
   beforeEach(() => { logged = []; console.error = err => logged.push(err); });
   afterEach(() => { console.error = originalLog; });

   function handle(err, req = {}) {
      let status, body;
      const res = { status(n) { status = n; return this; }, send(value) { body = value; } };
      errorHandler(err, req, res, assert.fail);
      assert.deepEqual(logged, [err]);
      assert.equal(body.status, status);
      return body;
   }

   function respond(code, column, req) {
      return handle(Object.assign(new Error('select * from private_table - invalid input syntax'), {
         code, column, table: 'private_table', constraint: 'private_constraint',
         severity: 'ERROR', detail: 'database diagnostic'
      }), req);
   }

   for (const [code, status, message] of [
      ['22P02', 400, 'A value is not valid for this field.'],
      ['23502', 400, 'A required value is missing.'],
      ['23503', 409, 'A related record is missing or still in use.'],
      ['23505', 409, 'A record with these values already exists.'],
      ['23514', 400, 'A value is not allowed for this field.'],
      ['22003', 400, 'A number is too large for this field.'],
      ['22007', 400, 'Enter a valid date or time.'],
      ['22008', 400, 'Enter a valid date or time.']
   ]) {
      it(`maps ${code} without serializing database diagnostics`, () => {
         assert.deepEqual(respond(code, 'internal_column'), { status, message });
      });
   }
   it('uses the spelling of the submitted field', () => {
      assert.equal(respond('23502', 'estimated_time', { body: { workDescription: { estimatedTime: null } } }).field, 'estimatedTime');
   });
   it('ignores inherited fields and never infers a field from a constraint', () => {
      assert.deepEqual(respond('23505', 'internal_column', { params: Object.create({ internal_column: true }) }),
         { status: 409, message: 'A record with these values already exists.' });
   });
   for (const code of ['42P01', 'XX000', undefined]) {
      it(`hides unexpected failures (${code || 'uncoded'})`, () => {
         assert.deepEqual(respond(code), { status: 500, message: 'An unexpected error occurred.' });
      });
   }
   it('returns the global 500 envelope for uncoded application failures', () => {
      assert.deepEqual(handle(new Error('internal diagnostic')), { status: 500, message: 'An unexpected error occurred.' });
   });
   it('keeps the legacy read envelope for a driver outage and maps actionable refusals', () => {
      for (const [code, http, body] of [
         ['57P01', 200, { status: 500, message: 'Lookup failed.' }],
         ['22P02', 400, { status: 400, message: 'A value is not valid for this field.' }]
      ]) {
         const err = Object.assign(new Error('select * from private_table - private diagnostic'), { code });
         let status = 200, response;
         const res = { status(n) { status = n; return this; }, send(value) { response = value; } };
         sendLegacyReadError(err, {}, res, 'Lookup failed.');
         assert.equal(status, http);
         assert.deepEqual(response, body);
         assert.equal(logged.at(-1), err);
      }
   });
   it('identifies malformed JSON without echoing submitted content', () => {
      const err = Object.assign(new SyntaxError('Unexpected token in private content'), { type: 'entity.parse.failed', status: 400 });
      assert.deepEqual(handle(err), { status: 400, message: 'Invalid JSON in request body.' });
   });
   for (const [code, message] of [
      ['P0400', 'Choose a billing entity'], ['P0403', 'Only admins can reclassify work'],
      ['P0404', 'Billing entity not found in this account'], ['P0409', 'An issued number prefix is permanent']
   ]) {
      it(`preserves the public ${code} trigger reason after Knex wraps it`, () => {
         const err = Object.assign(new Error(`update "billing_entities" set "name" = 'a - b' - ${message}`), { code });
         assert.deepEqual(handle(err), { status: Number(code.slice(2)), code, message });
      });
   }
   it('preserves a trigger reason received directly from pg', () => {
      const err = Object.assign(new Error('Billing entity is inactive'), { code: 'P0409', severity: 'ERROR' });
      assert.equal(handle(err).message, 'Billing entity is inactive');
   });
   it('redacts unexpected diagnostics even with an application-defined SQLSTATE', () => {
      const err = Object.assign(new Error('update private_table - constraint "private_constraint"'), { code: 'P0409' });
      assert.equal(handle(err).message, 'The requested change could not be completed.');
   });
   it('recognizes an uncoded Knex compilation exception by its first stack frame', async () => {
      const db = require('knex')({ client: 'pg' });
      try {
         assert.throws(() => db.raw('?', [1, 2]).toSQL(), err => {
            assert.match(err.message, /^Expected 2 bindings/);
            assert.equal(databaseFailure(err).status, 500);
            return true;
         });
      } finally {
         await db.destroy();
      }
   });
   it('recognizes a Knex query without a pg code or driver stack', () => {
      assert.equal(databaseFailure(new Error('select * from "private_table" - query failed')).status, 500);
   });
   it('keeps the billing-entity duplicate response and logs the original pg error', async () => {
      const router = require('../../src/endpoints/billingEntities/entities-router');
      const service = require('../../src/endpoints/billingEntities/entities-service');
      const create = service.create;
      const err = Object.assign(new Error('insert into "billing_entities" - duplicate key value'), {
         code: '23505', severity: 'ERROR', constraint: 'private_constraint'
      });
      service.create = async () => { throw err; };
      try {
         const layer = router.stack.find(layer => layer.route?.path === '/' && layer.route.methods.post);
         const handler = layer.route.stack.at(-1).handle;
         const req = { params: {}, body: {}, app: { get: () => ({}) }, user: { account_id: 1, user_id: 2 } };
         let status, body;
         await handler(req, { status(n) { status = n; return this; }, send(value) { body = value; } });
         assert.equal(status, 409);
         assert.deepEqual(body, { status, code: '23505', message: 'That business name, prefix, alias or request is already in use.' });
         assert.deepEqual(logged, [err]);
      } finally {
         service.create = create;
      }
   });
});
