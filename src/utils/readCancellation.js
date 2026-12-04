'use strict';
const { AsyncLocalStorage } = require('node:async_hooks');
const readScope = new AsyncLocalStorage();

class CancelledError extends Error {
   constructor() {
      super('Client disconnected during a read');
      this.name = 'CancelledError';
   }
}

function requestSignal(req, res, next) {
   const controller = new AbortController();
   Object.defineProperty(req, 'signal', { value: controller.signal, configurable: true });
   res.locals.signal = controller.signal;
   const abort = () => {
      if (!res.writableEnded) controller.abort();
   };
   // IncomingMessage also emits close on normal completion of the request body.
   // For a complete request, the response observes a later socket disconnect.
   req.once('close', () => {
      let destroyed = false;
      try {
         destroyed = Boolean(req.socket?.destroyed);
      } catch {
         // An unavailable socket provides no disconnect evidence.
      }
      if (!req.complete || destroyed) abort();
   });
   res.once('close', abort);
   next();
}

const currentSignal = () => readScope.getStore();
function checkCancelled(signal = currentSignal()) {
   if (signal?.aborted) throw new CancelledError();
}

function runRead(signal, fn) {
   // Without a usable signal, never fall back to an enclosing read scope's signal.
   if (signal !== undefined) checkCancelled(signal);
   return readScope.run(signal, fn);
}

// Install only at a known read boundary, after authorization and body parsing.
// req.signal can be an unsafe getter on bare IncomingMessage objects (no socket);
// treat anything unreadable as "never cancelled".
function safeSignal(req) {
   try {
      const signal = req?.signal;
      const usable = typeof signal?.aborted === 'boolean'
         && typeof signal.addEventListener === 'function'
         && typeof signal.removeEventListener === 'function';
      return usable ? signal : undefined;
   } catch {
      return undefined;
   }
}

// Forward exactly the arguments received so the handler sees the same next
// semantics, and keep its arity for frameworks that inspect fn.length.
const readHandler = handler => {
   const wrapped = function (...args) {
      return runRead(safeSignal(args[0]), () => handler.apply(this, args));
   };
   Object.defineProperty(wrapped, 'length', { value: handler.length, configurable: true });
   return wrapped;
};

// pg executes one statement at a time per backend. Submit parallel snapshot reads
// in order so an abort cancels the active statement and skips queued statements.
const pending = new WeakMap();

// Knex opens a second connection for pg_cancel_backend. Bound both opening it and
// its acknowledgement so a stalled cancel cannot pin the transaction, pool slot or
// heavy-gate slot of the read it was meant to stop.
const CANCEL_TIMEOUT_MS = 5000;

// The cancel attempt is abandoned, so the backend may still be running the
// statement. Make sure this connection is never returned to the pool (Knex
// validates __knex__disposed on release) and drop its socket so the server
// stops the statement. Nulling processID is only a backstop for a cancel that has
// not yet read it; it cannot retract a PID already bound into a sent statement, which
// is why the cancel transport is closed first (see startCancellation).
function discardConnection(connection, reason) {
   connection.__knex__disposed = reason;
   try {
      connection.processID = null;
   } catch {
      // A read-only processID leaves statement_timeout and the socket close as the bounds.
   }
   try {
      const stream = connection.connection?.stream;
      if (typeof stream?.destroy === 'function') stream.destroy();
      else if (typeof connection.end === 'function') connection.end();
   } catch {
      // Already closed; disposal above still keeps it out of the pool.
   }
}

function closeTransport(raw) {
   try {
      const stream = raw?.connection?.stream;
      if (typeof stream?.destroy === 'function') stream.destroy();
      else if (typeof raw?.end === 'function') Promise.resolve(raw.end()).catch(() => {});
   } catch {
      // Already closed.
   }
}

// Run client.cancelQuery on a scoped view of the client. Knex's cancelQuery acquires
// its own connection through this.acquireRawConnection(), which builds a driver
// Client and then connects it. The scoped driver subclass (a) gives that Client a
// driver-enforced connect timeout within the cancellation deadline and (b) records it
// at construction, before its handshake starts, so the deadline can destroy a socket
// whose handshake never settles. A connection that arrives after abandon() is closed
// instead of used, so the cancel statement is never submitted late.
function startCancellation(client, connection, timeoutMs) {
   const opened = new Set();
   let abandoned = false;
   const track = raw => {
      if (abandoned) closeTransport(raw);
      else opened.add(raw);
   };
   const scoped = Object.create(client);
   const Base = client.driver?.Client;
   if (typeof Base === 'function') {
      const boundConnect = config => {
         // Copy descriptors, not enumerable values: Knex hides the password as a
         // non-enumerable property that a spread would silently drop.
         const source = typeof config === 'string' ? { connectionString: config } : config ?? {};
         const existing = Number(source.connectionTimeoutMillis);
         // Replace the timeout entry in the descriptor map rather than redefining it on the
         // copy: frozen settings carry a non-configurable entry that cannot be redefined.
         const descriptors = {
            ...Object.getOwnPropertyDescriptors(source),
            connectionTimeoutMillis: {
               value: existing > 0 ? Math.min(existing, timeoutMs) : timeoutMs,
               enumerable: true, writable: true, configurable: true
            }
         };
         return Object.create(Object.getPrototypeOf(source), descriptors);
      };
      class CancelClient extends Base {
         constructor(config, ...rest) {
            super(boundConnect(config), ...rest);
            track(this);
         }
      }
      scoped.driver = Object.create(client.driver, { Client: { value: CancelClient } });
   }
   scoped.acquireRawConnection = async function (...args) {
      const raw = await client.acquireRawConnection.apply(scoped, args);
      if (abandoned) {
         closeTransport(raw);
         throw new Error('Read cancellation abandoned');
      }
      opened.add(raw);
      return raw;
   };
   const done = new Promise(start => start(scoped.cancelQuery(connection)));
   const closeOpened = () => {
      for (const raw of opened) closeTransport(raw);
      opened.clear();
   };
   // A successful cancelQuery has already destroyed its connection. A rejected one may
   // not have (a failed acquisition or statement can leave the socket open), and the
   // deadline handler would find nothing to close once the set is cleared, so close first.
   done.then(() => opened.clear(), closeOpened);
   const abandon = () => {
      abandoned = true;
      closeOpened();
   };
   return { done, abandon };
}

function queryRead(client, connection, signal, execute, { cancelTimeoutMs = CANCEL_TIMEOUT_MS } = {}) {
   const previous = pending.get(connection);
   const run = async () => {
      checkCancelled(signal);
      let cancellation;
      const abandoned = Promise.withResolvers();
      abandoned.promise.catch(() => {});
      const targetSettled = Promise.withResolvers();
      const abort = () => {
         cancellation = new Promise(resolve => {
            let timer, attempt;
            const finish = () => {
               clearTimeout(timer);
               resolve();
            };
            timer = setTimeout(() => {
               console.warn('[db] Timed out interrupting disconnected read; discarding its connection');
               // Close the cancel transport, then discard the target, both before the slot is released.
               attempt?.abandon();
               discardConnection(connection, 'Read cancellation timed out');
               abandoned.reject(new CancelledError());
               finish();
            }, cancelTimeoutMs);
            // A synchronous throw from cancelQuery rejects done like any other failure.
            attempt = startCancellation(client, connection, cancelTimeoutMs);
            attempt.done.then(finish, () => {
               // A failed cancel leaves the statement running. Keep the deadline armed until
               // the target settles, so a stalled statement is still discarded at the bound.
               // SET LOCAL statement_timeout also bounds the query if cancellation fails.
               console.debug('[db] Unable to interrupt disconnected read');
               targetSettled.promise.then(finish);
            });
         });
      };
      signal.addEventListener('abort', abort, { once: true });
      try {
         // A synchronous throw from execute rejects like any other failure.
         const target = new Promise(start => start(execute()));
         target.then(targetSettled.resolve, targetSettled.resolve);
         return await Promise.race([target, abandoned.promise]);
      } finally {
         signal.removeEventListener('abort', abort);
         // Keep the backend pinned until pg_cancel_backend has been acknowledged.
         if (cancellation) await cancellation;
         checkCancelled(signal);
      }
   };
   const result = previous ? previous.then(run, run) : run();
   pending.set(connection, result);
   const clear = () => {
      if (pending.get(connection) === result) pending.delete(connection);
   };
   result.then(clear, clear);
   return result;
}

// Transaction cleanup can be requested while a sibling Promise.all read is
// still running. Drain it before COMMIT/ROLLBACK can release the connection.
const pendingRead = connection => pending.get(connection)?.catch(() => {});

module.exports = { requestSignal, readHandler, runRead, currentSignal, checkCancelled, CancelledError, queryRead, pendingRead };
