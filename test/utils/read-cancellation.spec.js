'use strict';
require('express-async-errors');
const assert = require('node:assert/strict');
const { EventEmitter } = require('node:events');
const { setImmediate: nextTurn } = require('node:timers/promises');
const { requestSignal, readHandler, currentSignal, runRead, CancelledError } = require('../../src/utils/readCancellation');
const { runBatches } = require('../../src/utils/cooperative');
const { errorHandler } = require('../../src/serverResponses/errors');
const { storage } = require('../../src/utils/auditContext');
const knex = require('knex');

function request() {
   const req = new EventEmitter(), res = new EventEmitter();
   res.locals = {};
   requestSignal(req, res, () => {});
   assert.equal(req.signal, res.locals.signal);
   return { req, res };
}

describe('abandoned read requests', () => {
   it('stops a running CPU loop when the request closes', async () => {
      const { req, res } = request();
      let count = 0;
      function* steps() {
         for (; count < 10000000; count++) yield;
      }
      setImmediate(() => req.emit('close'));
      await assert.rejects(readHandler(() => runBatches(steps()))(req, res), CancelledError);
      assert.ok(count > 0 && count < 10000000);
      // No response methods on this object. Sending or forwarding would fail.
      errorHandler(new CancelledError(), req, res, assert.fail);
   });

   it('handles a complete POST body followed by either a normal finish or a disconnect', () => {
      for (const finished of [false, true]) {
         const { req, res } = request();
         req.complete = true;
         req.socket = { destroyed: false };
         req.emit('close');
         assert.equal(req.signal.aborted, false);
         res.writableEnded = finished;
         res.emit('close');
         assert.equal(req.signal.aborted, !finished);
      }
   });

   it('cancels one active snapshot query, drains cancellation before rollback, and skips queued work', async () => {
      const { req, res } = request();
      const client = knex({ client: 'pg' }).client;
      client.transacting = true;
      const connection = {}, statements = [];
      const active = Promise.withResolvers(), result = Promise.withResolvers(), acknowledgement = Promise.withResolvers();
      client._query = async (_conn, query) => {
         statements.push(query.sql);
         if (query.sql === 'select slow') {
            active.resolve();
            await result.promise;
         }
         return query;
      };
      let cancels = 0;
      client.cancelQuery = async conn => {
         assert.equal(conn, connection);
         cancels++;
         await acknowledgement.promise;
      };
      await storage.run({ request: req }, () => runRead(req.signal, async () => {
         const sql = text => client.query(connection, text);
         await sql('BEGIN');
         await sql('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
         const reads = Promise.allSettled([sql('select slow'), sql('select queued')]);
         await active.promise;
         res.emit('close');
         result.resolve();
         const rollback = sql('ROLLBACK');
         await nextTurn();
         assert.equal(cancels, 1);
         assert.ok(!statements.includes('ROLLBACK'));
         acknowledgement.resolve();
         for (const read of await reads) assert.ok(read.reason instanceof CancelledError);
         await rollback;
         assert.ok(statements.includes("SET LOCAL statement_timeout = '60s'"));
         assert.ok(!statements.includes('select queued'));
         assert.equal(statements.at(-1), 'ROLLBACK');
      }));
   });

   it('sets the scope and timeout in one round trip before each standalone read on a reused connection', async () => {
      const client = knex({ client: 'pg' }).client, connection = {};
      const calls = [];
      client._query = async (conn, query) => {
         assert.equal(conn, connection);
         calls.push(query);
         return query;
      };
      for (const billingEntityId of [3, null]) {
         calls.length = 0;
         const ctx = { billingScope: true, billingEntityId, user: { user_id: 7, display_name: 'Reader' },
            source: 'grid', correlationId: 'request', reason: 'test' };
         await storage.run(ctx, () => runRead(new AbortController().signal, () => client.query(connection, 'select 1')));
         assert.deepEqual(calls.map(q => q.sql.split(' ')[0]), ['BEGIN', 'SELECT', 'select', 'COMMIT']);
         assert.equal(calls[0].sql, 'BEGIN READ ONLY');
         assert.deepEqual([...calls[1].sql.matchAll(/set_config\('([^']+)', \$\d+, true\)/g)].map(m => m[1]),
            ['app.actor_user_id', 'app.actor_name', 'app.audit_source', 'app.correlation_id', 'app.audit_reason',
               'app.billing_entity_id', 'search_path', 'statement_timeout']);
         assert.deepEqual(calls[1].bindings, ['7', 'Reader', 'grid', 'request', 'test',
            billingEntityId == null ? '' : '3', 'billing_reads, billing_scope, public', '60s']);
      }
   });

   it('skips the standalone business query when the request closes during setup', async () => {
      const { req, res } = request();
      const client = knex({ client: 'pg' }).client, connection = {}, statements = [];
      let cancels = 0;
      client.cancelQuery = async conn => { assert.equal(conn, connection); cancels++; };
      client._query = async (_conn, query) => {
         statements.push(query.sql);
         if (query.sql.includes('set_config')) res.emit('close');
         return query;
      };
      await assert.rejects(storage.run({ request: req }, () => runRead(req.signal, () => client.query(connection, 'select 1'))), CancelledError);
      assert.equal(cancels, 1);
      assert.deepEqual(statements.map(sql => sql.split(' ')[0]), ['BEGIN', 'SELECT', 'ROLLBACK']);
   });

   it('cancels a standalone report CTE and rolls back before returning the connection', async () => {
      const { req, res } = request();
      const client = knex({ client: 'pg' }).client;
      const connection = {}, statements = [];
      const active = Promise.withResolvers(), result = Promise.withResolvers();
      const cte = 'with report as (select 1) select * from report';
      client._query = async (_conn, query) => {
         statements.push(query.sql);
         if (query.sql === cte) {
            active.resolve();
            await result.promise;
         }
         return query;
      };
      client.cancelQuery = async conn => {
         assert.equal(conn, connection);
         result.reject(Object.assign(new Error('query cancelled'), { code: '57014' }));
      };
      const read = storage.run({ request: req }, () => runRead(req.signal, () => client.query(connection, cte)));
      await active.promise;
      res.emit('close');
      await assert.rejects(read, CancelledError);
      assert.equal(statements[0], 'BEGIN READ ONLY');
      assert.equal(statements.at(-1), 'ROLLBACK');
   });

   it('opts in only the preview mode of the real createInvoice POST', async () => {
      const router = require('../../src/endpoints/invoice/invoice-router');
      const route = router.stack.find(layer => layer.route?.path === '/createInvoice/:accountID/:userID').route;
      const handler = route.stack.at(-1).handle;
      for (const mode of [null, 'isFinalized', 'isCsvOnly', 'isRoughDraft']) {
         const { req, res } = request();
         req.params = { accountID: '1', userID: '1' };
         req.body = { invoiceConfiguration: { invoicesToCreate: [{ customer_id: 1 }],
            invoiceCreationSettings: mode ? { [mode]: true } : {} } };
         const observed = [];
         const query = { where: () => query, whereIn: () => query, select: () => [] };
         req.app = { get: () => () => { observed.push(currentSignal()); return query; } };
         res.status = () => res;
         res.send = () => {};
         res.emit('close');
         const nextCalls = [];
         const next = (...args) => { nextCalls.push(args); };
         if (mode) {
            await handler(req, res, next);
            await nextTurn();
            assert.deepEqual(observed, [undefined], mode);
            assert.deepEqual(nextCalls, [], mode);
         } else {
            // express-async-errors forwards the rejection to next and returns the rejected promise.
            await assert.rejects(handler(req, res, next), CancelledError);
            await nextTurn();
            assert.equal(nextCalls.length, 1);
            assert.equal(nextCalls[0].length, 1);
            assert.ok(nextCalls[0][0] instanceof CancelledError);
            assert.deepEqual(observed, []);
         }
      }
   });

   it('treats a throwing socket getter on close as no disconnect evidence', () => {
      const { req, res } = request();
      req.complete = true;
      Object.defineProperty(req, 'socket', { get() { throw new TypeError('no socket'); }, configurable: true });
      assert.doesNotThrow(() => req.emit('close'));
      assert.equal(req.signal.aborted, false);
      res.emit('close');
      assert.equal(req.signal.aborted, true);
   });

   it('ignores partial or throwing signals when wrapping a read handler', async () => {
      for (const req of [
         { signal: { aborted: false } },
         { signal: { aborted: false, addEventListener() {} } },
         { get signal() { throw new TypeError("Cannot read properties of undefined (reading 'signal')"); } },
         {}
      ]) {
         let seen = 'unset';
         await readHandler((r, res, next) => { seen = currentSignal(); assert.equal(typeof next, 'function'); })(req, {}, () => {});
         assert.equal(seen, undefined);
      }
   });

   it('runs a signal-less request with no signal inside an aborted enclosing scope', async () => {
      const controller = new AbortController();
      let seen = 'unset';
      await runRead(controller.signal, async () => {
         controller.abort();
         await readHandler(() => { seen = currentSignal(); })({}, {}, () => {});
      });
      assert.equal(seen, undefined);
   });

   it('lets an in-flight write and its transaction commit after the browser closes', async () => {
      const { req, res } = request();
      const client = knex({ client: 'pg' }).client;
      client.transacting = true;
      const connection = {}, statements = [];
      client.cancelQuery = assert.fail;
      client._query = async (_conn, query) => {
         statements.push(query.sql);
         if (query.sql.startsWith('update')) res.emit('close');
         return query;
      };
      await storage.run({ request: req }, async () => {
         assert.equal(currentSignal(), undefined);
         await client.query(connection, 'BEGIN');
         await client.query(connection, 'update test_table set amount = 2');
         assert.equal(req.signal.aborted, true);
         await client.query(connection, 'COMMIT');
      });
      assert.equal(statements.at(-1), 'COMMIT');
      assert.ok(!statements.some(sql => sql.includes('statement_timeout')));
   });
});
