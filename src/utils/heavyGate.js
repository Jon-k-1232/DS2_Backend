'use strict';
// Bounded concurrency for heavy per-client reports (Explain this account, an Account audit run, an Audit record
// PDF rebuild). Each one reads a client's whole ledger and computes over it, so a dozen at once pin the process and
// hold pool connections that cheap endpoints need. At most `limit` run at once per process; the rest wait in
// arrival order. A waiter that is not started within `maxWaitMs` is refused with a 503 error carrying `retryAfter`
// (seconds), so the HTTP caller can answer with Retry-After instead of timing out.

const { CancelledError } = require('./readCancellation');

const DEFAULT_LIMIT = 2;
const DEFAULT_MAX_WAIT_MS = 20000;

function busyError(name, maxWaitMs) {
   const err = new Error('The server is busy with other reports. Please retry in a few seconds.');
   err.statusCode = 503;
   err.code = 'REPORT_BUSY';
   err.retryAfter = Math.max(1, Math.ceil(maxWaitMs / 4000));
   err.gate = name;
   return err;
}

/**
 * createGate({ limit, maxWaitMs, name }) → { run(fn, { maxWaitMs }), stats() }.
 * run(fn) resolves or rejects with fn's own result once a slot is free. `maxWaitMs: Infinity` waits without a cap
 * (a background job, which has no HTTP caller to answer). `signal` (an AbortSignal, the request's): a waiter whose
 * signal aborts leaves the queue at once, its timer cleared, and rejects with CancelledError; an already-aborted
 * signal rejects without queueing. Once fn has started, cancelling it is fn's own business.
 */
function createGate({ limit = DEFAULT_LIMIT, maxWaitMs = DEFAULT_MAX_WAIT_MS, name = 'heavy' } = {}) {
   let active = 0;
   const waiting = [];

   function release() {
      active--;
      while (waiting.length) {
         const next = waiting.shift();
         if (next.done) continue;
         next.done = true;
         if (next.timer) clearTimeout(next.timer);
         active++;
         next.start();
         return;
      }
   }

   async function run(fn, options = {}) {
      const wait = options.maxWaitMs ?? maxWaitMs;
      const { signal } = options;
      if (signal?.aborted) throw new CancelledError();
      if (active >= limit) {
         await new Promise((resolve, reject) => {
            const entry = { done: false, start: null, timer: null };
            const leaveQueue = () => {
               entry.done = true;
               if (entry.timer) clearTimeout(entry.timer);
               const at = waiting.indexOf(entry);
               if (at !== -1) waiting.splice(at, 1);
            };
            const onAbort = () => {
               if (entry.done) return;
               leaveQueue();
               reject(new CancelledError());
            };
            entry.start = () => {
               if (signal) signal.removeEventListener('abort', onAbort);
               resolve();
            };
            if (Number.isFinite(wait)) {
               entry.timer = setTimeout(() => {
                  if (entry.done) return;
                  leaveQueue();
                  if (signal) signal.removeEventListener('abort', onAbort);
                  reject(busyError(name, wait));
               }, wait);
               if (entry.timer.unref) entry.timer.unref();
            }
            if (signal) signal.addEventListener('abort', onAbort, { once: true });
            waiting.push(entry);
         });
      } else {
         active++;
      }
      try {
         return await fn();
      } finally {
         release();
      }
   }

   const stats = () => ({ active, waiting: waiting.length, limit });
   return { run, stats };
}

// One gate per process, shared by every heavy report: two Explains and an audit run never make three.
const heavyReports = createGate({ name: 'heavy-reports' });

module.exports = { createGate, heavyReports, DEFAULT_LIMIT, DEFAULT_MAX_WAIT_MS };
