'use strict';
const assert = require('node:assert/strict');
const { setTimeout: sleep } = require('node:timers/promises');
const { EventEmitter } = require('node:events');
const knex = require('knex');
const PgDialect = require('knex/lib/dialects/postgres');
const { queryRead, runRead, CancelledError } = require('../../src/utils/readCancellation');
const { createGate } = require('../../src/utils/heavyGate');
const { storage } = require('../../src/utils/auditContext');

const BOUND_MS = 50;

function targetConnection() {
   const connection = { processID: 4242, destroyed: 0 };
   connection.connection = { stream: { destroy() { connection.destroyed++; } } };
   return connection;
}

describe('read cancellation connection safety', () => {
   let debug, warn;
   beforeEach(() => {
      debug = console.debug;
      warn = console.warn;
      console.debug = () => {};
      console.warn = () => {};
   });
   afterEach(() => {
      console.debug = debug;
      console.warn = warn;
   });

   it('releases the heavy-gate slot and destroys the target when the cancel connection stalls', async () => {
      const gate = createGate({ limit: 1 });
      const connection = targetConnection();
      const controller = new AbortController();
      const client = { cancelQuery: () => new Promise(() => {}) };
      // The statement itself never returns either: only the bound can free the slot.
      const read = gate.run(() => queryRead(client, connection, controller.signal, () => new Promise(() => {}),
         { cancelTimeoutMs: BOUND_MS }));
      const outcome = read.then(() => 'resolved', error => error);
      await sleep(5);
      assert.equal(gate.stats().active, 1);
      const started = Date.now();
      controller.abort();
      assert.ok((await outcome) instanceof CancelledError);
      assert.ok(Date.now() - started < BOUND_MS * 10);
      assert.equal(gate.stats().active, 0);
      assert.ok(connection.__knex__disposed, 'target must not return to the pool');
      assert.equal(connection.destroyed, 1);
      assert.equal(connection.processID, null, 'a late cancel must not name a live backend');
      // A waiter behind the stalled read gets the slot.
      assert.equal(await gate.run(async () => 'next', { maxWaitMs: 100 }), 'next');
   });

   // Mirrors Knex's pg cancelQuery: open a separate connection, send pg_cancel_backend,
   // always destroy that connection afterwards.
   function cancelClient({ acquire, sendCancel }) {
      const client = {
         raws: [], statements: [],
         acquireRawConnection: acquire,
         async destroyRawConnection(raw) { raw.connection.stream.destroy(); },
         async cancelQuery(target) {
            const raw = await this.acquireRawConnection();
            try {
               client.statements.push(target.processID);
               await sendCancel(raw, target);
            } finally {
               await this.destroyRawConnection(raw);
            }
         }
      };
      return client;
   }
   const rawConnection = () => {
      const raw = { destroyed: 0 };
      raw.connection = { stream: { destroy() { raw.destroyed++; } } };
      return raw;
   };

   async function stalledRead(client, connection, gate) {
      const controller = new AbortController();
      const read = gate.run(() => queryRead(client, connection, controller.signal, () => new Promise(() => {}),
         { cancelTimeoutMs: BOUND_MS }));
      const outcome = read.then(() => 'resolved', error => error);
      await sleep(5);
      controller.abort();
      return outcome;
   }

   it('closes the cancel connection that is still being established, never using it late', async () => {
      const gate = createGate({ limit: 1 });
      const connection = targetConnection();
      const arriving = Promise.withResolvers();
      const raw = rawConnection();
      const client = cancelClient({ acquire: () => arriving.promise, sendCancel: async () => {} });
      assert.ok((await stalledRead(client, connection, gate)) instanceof CancelledError);
      assert.equal(gate.stats().active, 0);
      assert.ok(connection.__knex__disposed);
      assert.equal(connection.destroyed, 1);
      // The handshake finally completes after the gate has admitted others.
      arriving.resolve(raw);
      await sleep(5);
      assert.equal(raw.destroyed, 1, 'a late cancel connection is closed on arrival');
      assert.deepEqual(client.statements, [], 'no cancel statement is sent after abandonment');
   });

   it('closes the cancel connection when its acknowledgement stalls', async () => {
      const gate = createGate({ limit: 1 });
      const connection = targetConnection();
      const raw = rawConnection();
      const client = cancelClient({ acquire: async () => raw, sendCancel: () => new Promise(() => {}) });
      assert.ok((await stalledRead(client, connection, gate)) instanceof CancelledError);
      assert.equal(gate.stats().active, 0);
      assert.equal(client.statements.length, 1, 'the cancel was sent');
      assert.equal(raw.destroyed, 1, 'cancel transport closed at the deadline');
      assert.ok(connection.__knex__disposed);
      assert.equal(connection.destroyed, 1);
   });

   // The real Knex cancelQuery against a mocked pg driver whose handshake never settles.
   describe('through the Knex cancellation path', () => {
      function knexClient(connectionSettings = { host: 'db.invalid', user: 'u' }, { rejectAtTimeout = false } = {}) {
         const drivers = [];
         // Shared timeline: when each driver stream is destroyed, and whether Knex's
         // cancelQuery was still pending at that moment.
         const timeline = [];
         const cancel = { state: 'pending' };
         class MockDriverClient extends EventEmitter {
            constructor(config) {
               super();
               this.config = config;
               this.streamDestroyed = 0;
               this.ended = 0;
               this.connection = {
                  stream: {
                     destroy: () => {
                        this.streamDestroyed++;
                        timeline.push(`cancel stream destroyed (cancelQuery ${cancel.state})`);
                     }
                  }
               };
               drivers.push(this);
            }
            connect(callback) {
               if (!rejectAtTimeout) {
                  // The handshake never completes: leave the callback form unfired and give
                  // the promise form a promise that never settles, as pg does for a silent peer.
                  return typeof callback === 'function' ? undefined : new Promise(() => {});
               }
               // Like pg: report the failure through connect when connectionTimeoutMillis elapses,
               // via the callback form Knex uses and the promise form pg also offers.
               const failure = new Error('timeout expired');
               const ms = this.config.connectionTimeoutMillis;
               if (typeof callback === 'function') {
                  setTimeout(() => callback(failure), ms);
                  return undefined;
               }
               return new Promise((resolve, reject) => setTimeout(() => reject(failure), ms));
            }
            end() { this.ended++; return Promise.resolve(); }
         }
         class MockPg extends PgDialect {
            _driver() { return { Client: MockDriverClient }; }
         }
         const instance = knex({ client: MockPg, connection: connectionSettings });
         // Track settlement of Knex's own cancelQuery, separately from socket teardown.
         const knexCancelQuery = instance.client.cancelQuery;
         instance.client.cancelQuery = function (...args) {
            return knexCancelQuery.apply(this, args).then(
               value => { cancel.state = 'resolved'; return value; },
               error => { cancel.state = 'rejected'; throw error; });
         };
         return { instance, client: instance.client, drivers, timeline, cancel };
      }

      it('bounds the handshake and closes its socket at the deadline', async () => {
         const { instance, client, drivers, timeline, cancel } = knexClient();
         const gate = createGate({ limit: 1 });
         const connection = targetConnection();
         const destroyTarget = connection.connection.stream.destroy;
         connection.connection.stream.destroy = () => {
            timeline.push('target disposed');
            destroyTarget();
         };
         assert.ok((await stalledRead(client, connection, gate)) instanceof CancelledError);
         assert.equal(gate.stats().active, 0);
         assert.equal(drivers.length, 1, 'cancelQuery opened one cancel connection');
         assert.equal(drivers[0].config.connectionTimeoutMillis, BOUND_MS, 'driver-enforced connect timeout');
         assert.equal(cancel.state, 'pending', 'the handshake never settled, so cancelQuery is still pending');
         assert.deepEqual(timeline, ['cancel stream destroyed (cancelQuery pending)', 'target disposed'],
            'the deadline destroyed the still-pending handshake socket before disposing the target');
         assert.equal(drivers[0].streamDestroyed, 1, 'the handshake socket stream is destroyed');
         assert.ok(connection.__knex__disposed);
         assert.equal(connection.destroyed, 1);
         await instance.destroy();
      });

      it('frees the gate slot and discards the target when the cancel connect rejects before the bound', async () => {
         const { instance, client, drivers } = knexClient(
            { host: 'db.invalid', connectionTimeoutMillis: 5 }, { rejectAtTimeout: true });
         const gate = createGate({ limit: 1 });
         const connection = targetConnection();
         const events = [];
         const destroyTarget = connection.connection.stream.destroy;
         connection.connection.stream.destroy = () => {
            events.push('target disposed');
            destroyTarget();
         };
         // Record when Knex's own cancelQuery reports the connect failure.
         const knexCancelQuery = client.cancelQuery;
         client.cancelQuery = function (...args) {
            return knexCancelQuery.apply(this, args).catch(error => {
               events.push('cancelQuery rejected');
               throw error;
            });
         };
         const controller = new AbortController();
         const read = gate.run(() => queryRead(client, connection, controller.signal, () => new Promise(() => {}),
            { cancelTimeoutMs: 25 }));
         const outcome = read.then(() => 'resolved', error => error);
         await sleep(5);
         controller.abort();
         await sleep(75);
         assert.equal(drivers.length, 1);
         assert.equal(drivers[0].config.connectionTimeoutMillis, 5, 'the connect was bounded at the shorter timeout');
         assert.deepEqual(events, ['cancelQuery rejected', 'target disposed'],
            'Knex reported the connect failure before the cancellation deadline discarded the target');
         assert.ok(drivers[0].streamDestroyed >= 1, 'the cancel socket is destroyed after the connect rejects');
         assert.equal(gate.stats().active, 0, 'heavy-gate slot released');
         assert.ok(connection.__knex__disposed, 'target must not return to the pool');
         assert.equal(connection.destroyed, 1);
         assert.ok((await outcome) instanceof CancelledError);
         await instance.destroy();
      });

      it('passes non-enumerable connection settings to the cancel connection', async () => {
         const settings = { host: 'db.invalid', user: 'u' };
         Object.defineProperty(settings, 'password', { value: 'hidden-secret', enumerable: false });
         const { instance, client, drivers } = knexClient(settings);
         await stalledRead(client, targetConnection(), createGate({ limit: 1 }));
         assert.equal(drivers.length, 1);
         assert.equal(drivers[0].config.password, 'hidden-secret', 'non-enumerable setting survives');
         assert.equal(drivers[0].config.host, 'db.invalid');
         assert.equal(drivers[0].config.connectionTimeoutMillis, BOUND_MS);
         assert.equal(settings.connectionTimeoutMillis, undefined, 'the shared pool settings are not mutated');
         await instance.destroy();
      });

      it('bounds the cancel connection when the pool settings are frozen', async () => {
         // Knex clones the settings it is given, so freeze the client's own copy.
         const { instance, client, drivers } = knexClient({ host: 'db.invalid', user: 'u', connectionTimeoutMillis: 60000 });
         const settings = Object.freeze(client.connectionSettings);
         assert.ok(Object.isFrozen(client.connectionSettings), 'the client settings are frozen');
         const descriptor = Object.getOwnPropertyDescriptor(client.connectionSettings, 'connectionTimeoutMillis');
         assert.equal(descriptor.configurable, false, 'the timeout descriptor is non-configurable');
         assert.equal(descriptor.writable, false, 'the timeout descriptor is read-only');
         assert.ok((await stalledRead(client, targetConnection(), createGate({ limit: 1 }))) instanceof CancelledError);
         assert.equal(drivers.length, 1, 'the cancel driver is still constructed');
         assert.equal(drivers[0].config.connectionTimeoutMillis, BOUND_MS);
         assert.equal(drivers[0].config.host, 'db.invalid');
         assert.equal(settings.connectionTimeoutMillis, 60000, 'pool settings retain their timeout');
         await instance.destroy();
      });

      it('never lengthens a shorter connect timeout the pool already configures', async () => {
         const { instance, client, drivers } = knexClient({ host: 'db.invalid', connectionTimeoutMillis: 10 });
         const gate = createGate({ limit: 1 });
         await stalledRead(client, targetConnection(), gate);
         assert.equal(drivers[0].config.connectionTimeoutMillis, 10);
         await instance.destroy();
      });

      it('caps a longer configured connect timeout at the cancellation deadline', async () => {
         const { instance, client, drivers } = knexClient({ host: 'db.invalid', connectionTimeoutMillis: 60000 });
         const gate = createGate({ limit: 1 });
         await stalledRead(client, targetConnection(), gate);
         assert.equal(drivers[0].config.connectionTimeoutMillis, BOUND_MS);
         await instance.destroy();
      });
   });

   it('bounds the cancel acknowledgement when the statement finishes first', async () => {
      const connection = targetConnection();
      const controller = new AbortController();
      const client = { cancelQuery: () => new Promise(() => {}) };
      const read = queryRead(client, connection, controller.signal, async () => {
         controller.abort();
         return 'rows';
      }, { cancelTimeoutMs: BOUND_MS });
      await assert.rejects(read, CancelledError);
      assert.ok(connection.__knex__disposed);
      assert.equal(connection.destroyed, 1);
   });

   it('treats a cancelQuery that throws synchronously as a failed cancel', async () => {
      const connection = targetConnection();
      const controller = new AbortController();
      const client = { cancelQuery() { throw new Error('no pool'); } };
      const read = queryRead(client, connection, controller.signal, async () => {
         controller.abort();
         return 'rows';
      }, { cancelTimeoutMs: BOUND_MS });
      await assert.rejects(read, CancelledError);
      assert.equal(connection.__knex__disposed, undefined);
      assert.equal(connection.destroyed, 0);
   });

   it('keeps the connection when the cancel is acknowledged within the bound', async () => {
      const connection = targetConnection();
      const controller = new AbortController();
      const result = Promise.withResolvers();
      const client = {
         cancelQuery: async () => {
            await sleep(5);
            result.reject(Object.assign(new Error('query cancelled'), { code: '57014' }));
         }
      };
      const read = queryRead(client, connection, controller.signal, () => {
         setImmediate(() => controller.abort());
         return result.promise;
      }, { cancelTimeoutMs: BOUND_MS * 10 });
      await assert.rejects(read);
      assert.equal(connection.__knex__disposed, undefined);
      assert.equal(connection.destroyed, 0);
      assert.equal(connection.processID, 4242);
   });
});

describe('read-only transaction setup failure', () => {
   function setup({ failRollback = false } = {}) {
      const client = knex({ client: 'pg' }).client;
      client.transacting = true;
      const connection = {}, statements = [], connections = [];
      client._query = async (conn, query) => {
         statements.push(query.sql);
         connections.push(conn);
         if (query.sql.includes('statement_timeout')) throw new Error('SET LOCAL failed');
         if (failRollback && query.sql === 'ROLLBACK') throw new Error('ROLLBACK failed');
         return query;
      };
      return { client, connection, statements, connections };
   }
   const begin = (client, connection) => storage.run({ source: 'test' },
      () => runRead(new AbortController().signal, () => client.query(connection, 'BEGIN READ ONLY')));

   it('rolls back on the same connection when SET LOCAL fails after BEGIN', async () => {
      const { client, connection, statements, connections } = setup();
      await assert.rejects(begin(client, connection), /SET LOCAL failed/);
      assert.deepEqual(statements, ['BEGIN READ ONLY', "SET LOCAL statement_timeout = '60s'", 'ROLLBACK']);
      assert.equal(connections.length, 3);
      for (const used of connections) assert.equal(used, connection, 'BEGIN, SET LOCAL and ROLLBACK share the connection');
      assert.equal(connection.__knex__disposed, undefined);
      assert.equal(connection.__ds2AuditReadOnly, false);
   });

   it('marks the connection disposed when that rollback fails too', async () => {
      const { client, connection, statements, connections } = setup({ failRollback: true });
      await assert.rejects(begin(client, connection), /SET LOCAL failed/);
      assert.equal(statements.at(-1), 'ROLLBACK');
      for (const used of connections) assert.equal(used, connection);
      assert.ok(connection.__knex__disposed);
   });

   describe('standalone read', () => {
      const select = (client, connection) => storage.run({ source: 'test' },
         () => runRead(new AbortController().signal, () => client.query(connection, 'SELECT 1')));

      it('rolls back on the same connection when standalone context setup fails', async () => {
         const { client, connection, statements, connections } = setup();
         client.transacting = false;
         await assert.rejects(select(client, connection), /SET LOCAL failed/);
         assert.equal(statements.length, 3);
         assert.equal(statements[0], 'BEGIN READ ONLY');
         assert.match(statements[1], /set_config\('statement_timeout'/);
         assert.equal(statements[2], 'ROLLBACK');
         for (const used of connections) assert.equal(used, connection);
         assert.equal(connection.__knex__disposed, undefined);
      });

      it('disposes the connection and rethrows the setup error when ROLLBACK fails too', async () => {
         const { client, connection, statements } = setup({ failRollback: true });
         client.transacting = false;
         await assert.rejects(select(client, connection), /SET LOCAL failed/);
         assert.equal(statements.at(-1), 'ROLLBACK');
         assert.ok(connection.__knex__disposed, 'connection must not be reused');
         assert.equal(connection.__ds2AuditReadOnly, false);
      });
   });

   it('leaves rollback of a failed SET TRANSACTION to Knex', async () => {
      const { client, connection, statements } = setup();
      await storage.run({ source: 'test' }, () => runRead(new AbortController().signal, async () => {
         await client.query(connection, 'BEGIN');
         await assert.rejects(client.query(connection, 'SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY'),
            /SET LOCAL failed/);
      }));
      assert.ok(!statements.includes('ROLLBACK'));
   });
});
