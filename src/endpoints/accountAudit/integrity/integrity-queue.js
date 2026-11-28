'use strict';
// Per-client debounce with bounded concurrency (1 job at a time per account).
//
// schedule() only arms a timer, so a save never waits on a check. After `debounceMs`
// of quiet for that client the job joins its account's chain; each chain runs one
// job at a time. A failing job is reported to onError and never thrown to the caller.
// runNow() puts a job on the SAME chain without the debounce (the nightly sweep), so a
// sweep result and an after-write result for one account can never run at the same time.
// Re-arming a client merges the businesses (entityIds) the earlier triggers named.
function createIntegrityQueue({ run, debounceMs = 2000, onError = e => console.error('[integrity] check failed:', e && e.message),
   setTimer = setTimeout, clearTimer = clearTimeout } = {}) {
   const timers = new Map();   // `${accountId}:${customerId}` -> { handle, job }
   const chains = new Map();   // accountId -> tail promise
   const stats = { scheduled: 0, started: 0, finished: 0, failed: 0, maxConcurrentPerAccount: 0 };
   const active = new Map();   // accountId -> running count

   // Runs `job` after the account's previous job; resolves/rejects with the job's own outcome.
   const enqueue = job => {
      const tail = chains.get(job.accountId) || Promise.resolve();
      const result = tail.then(async () => {
         active.set(job.accountId, (active.get(job.accountId) || 0) + 1);
         stats.maxConcurrentPerAccount = Math.max(stats.maxConcurrentPerAccount, active.get(job.accountId));
         stats.started++;
         try { const value = await run(job); stats.finished++; return value; }
         catch (error) { stats.failed++; throw error; }
         finally { active.set(job.accountId, active.get(job.accountId) - 1); }
      });
      const settled = result.then(() => {}, () => {}); // the chain itself never rejects
      chains.set(job.accountId, settled);
      settled.then(() => { if (chains.get(job.accountId) === settled) chains.delete(job.accountId); });
      return result;
   };

   const fire = key => {
      const entry = timers.get(key);
      if (!entry) return Promise.resolve();
      timers.delete(key);
      return enqueue(entry.job).catch(error => { try { onError(error, entry.job); } catch (_) { /* never throw out of the queue */ } });
   };

   const clean = job => {
      const accountId = Number(job.accountId), customerId = Number(job.customerId);
      if (!Number.isInteger(accountId) || !Number.isInteger(customerId) || accountId <= 0 || customerId <= 0) return null;
      const entityIds = [...new Set((job.entityIds || []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
      return { ...job, accountId, customerId, entityIds };
   };

   function schedule(input) {
      const job = clean(input);
      if (!job) return false;
      const key = `${job.accountId}:${job.customerId}`;
      const existing = timers.get(key);
      if (existing) {
         clearTimer(existing.handle);
         job.entityIds = [...new Set([...existing.job.entityIds, ...job.entityIds])];
      }
      const handle = setTimer(() => { fire(key); }, debounceMs);
      if (handle && typeof handle.unref === 'function') handle.unref();
      timers.set(key, { handle, job });
      stats.scheduled++;
      return true;
   }

   /** Run a job now on its account's chain (no debounce) and return its result. A pending armed trigger for the client is folded in. */
   function runNow(input) {
      const job = clean(input);
      if (!job) return Promise.reject(new Error('Invalid integrity job.'));
      const key = `${job.accountId}:${job.customerId}`;
      const existing = timers.get(key);
      if (existing) {
         clearTimer(existing.handle);
         timers.delete(key);
         job.entityIds = [...new Set([...existing.job.entityIds, ...job.entityIds])];
      }
      return enqueue(job);
   }

   /** Run every armed job now and wait for all chains (tests, shutdown). */
   async function flush() {
      const pending = [...timers.keys()].map(key => { const e = timers.get(key); clearTimer(e.handle); return fire(key); });
      await Promise.all(pending);
      await Promise.all([...chains.values()]);
   }

   return { schedule, runNow, flush, stats, pending: () => timers.size };
}

module.exports = { createIntegrityQueue };
