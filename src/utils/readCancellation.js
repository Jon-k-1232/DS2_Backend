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
      if (!req.complete || req.socket?.destroyed) abort();
   });
   res.once('close', abort);
   next();
}

const currentSignal = () => readScope.getStore();
function checkCancelled(signal = currentSignal()) {
   if (signal?.aborted) throw new CancelledError();
}

function runRead(signal, fn) {
   checkCancelled(signal);
   return readScope.run(signal, fn);
}

// Install only at a known read boundary, after authorization and body parsing.
const readHandler = handler => (req, res, next) => runRead(req.signal, () => handler(req, res, next));

// pg executes one statement at a time per backend. Submit parallel snapshot reads
// in order so an abort cancels the active statement and skips queued statements.
const pending = new WeakMap();
function queryRead(client, connection, signal, execute) {
   const previous = pending.get(connection);
   const run = async () => {
      checkCancelled(signal);
      let cancellation;
      const abort = () => {
         cancellation = client.cancelQuery(connection).catch(() => {
            // SET LOCAL statement_timeout also bounds the query if cancellation fails.
            console.debug('[db] Unable to interrupt disconnected read');
         });
      };
      signal.addEventListener('abort', abort, { once: true });
      try {
         return await execute();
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
