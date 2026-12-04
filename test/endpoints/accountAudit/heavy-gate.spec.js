'use strict';
// The heavy-report gate (utils/heavyGate): at most two computations at once per process, the rest queue in order,
// and a waiter not started within its limit is refused with 503 + Retry-After. Explain uses the shared gate.
const express = require('express');
const request = require('supertest');
const { createGate, heavyReports } = require('../../../src/utils/heavyGate');
const { requestSignal, CancelledError } = require('../../../src/utils/readCancellation');
const explainRouter =require('../../../src/endpoints/accountAudit/explain/explain-router');
const explainService = require('../../../src/endpoints/accountAudit/explain/explain-service');

const deferred = () => { let resolve, reject; const promise = new Promise((y, n) => { resolve = y; reject = n; }); return { promise, resolve, reject }; };
const tick = () => new Promise(resolve => setImmediate(resolve));
async function until(test, ms = 2000) {
   const end = Date.now() + ms;
   while (!test()) {
      if (Date.now() > end) throw new Error('condition not reached');
      await new Promise(resolve => setTimeout(resolve, 5));
   }
}

describe('heavy-report gate', () => {
   it('runs at most two at once and starts the rest in arrival order', async () => {
      const gate = createGate({ limit: 2, maxWaitMs: 5000 });
      const started = [], jobs = [1, 2, 3, 4].map(() => deferred());
      const results = jobs.map((job, i) => gate.run(() => { started.push(i + 1); return job.promise; }));
      await tick();
      expect(started).to.deep.equal([1, 2]);
      expect(gate.stats()).to.deep.equal({ active: 2, waiting: 2, limit: 2 });
      jobs[1].resolve('b');
      await tick();
      expect(started).to.deep.equal([1, 2, 3]);
      jobs[0].resolve('a'); jobs[2].resolve('c');
      await tick();
      expect(started).to.deep.equal([1, 2, 3, 4]);
      jobs[3].resolve('d');
      expect(await Promise.all(results)).to.deep.equal(['a', 'b', 'c', 'd']);
      expect(gate.stats()).to.deep.equal({ active: 0, waiting: 0, limit: 2 });
   });

   it('refuses a waiter that is not started in time with 503 and Retry-After; it never runs', async () => {
      const gate = createGate({ limit: 1, maxWaitMs: 30 });
      const holder = deferred();
      const held = gate.run(() => holder.promise);
      let ran = false;
      const refused = await gate.run(() => { ran = true; }).catch(e => e);
      expect(refused).to.include({ statusCode: 503, code: 'REPORT_BUSY' });
      expect(refused.retryAfter).to.be.at.least(1);
      holder.resolve('done');
      expect(await held).to.equal('done');
      await tick();
      expect(ran).to.equal(false);
      expect(gate.stats()).to.deep.equal({ active: 0, waiting: 0, limit: 1 });
   });

   it('removes timed-out waiters from the queue, not just from the count', async () => {
      const gate = createGate({ limit: 1, maxWaitMs: 20 });
      const holder = deferred();
      const held = gate.run(() => holder.promise);
      const refused = [1, 2, 3].map(() => gate.run(() => 'never').catch(e => e));
      expect(gate.stats().waiting).to.equal(3); // gate.run enqueues synchronously, before any timer can fire
      const errors = await Promise.all(refused);
      errors.forEach(e => expect(e).to.include({ statusCode: 503, code: 'REPORT_BUSY' }));
      errors.forEach(e => expect(e.retryAfter).to.be.at.least(1));
      // The slot is still held: nothing is left in the queue to be skipped on release.
      expect(gate.stats()).to.deep.equal({ active: 1, waiting: 0, limit: 1 });
      holder.resolve();
      await held;
      expect(gate.stats()).to.deep.equal({ active: 0, waiting: 0, limit: 1 });
   });

   it('releases the slot when the computation fails, and a background caller can wait without a cap', async () => {
      const gate = createGate({ limit: 1, maxWaitMs: 10 });
      const holder = deferred();
      const failing = gate.run(() => holder.promise);
      const patient = gate.run(() => 'ran', { maxWaitMs: Infinity });
      await new Promise(resolve => setTimeout(resolve, 40)); // past the default wait
      holder.reject(new Error('boom'));
      expect(await failing.catch(e => e.message)).to.equal('boom');
      expect(await patient).to.equal('ran');
      expect(gate.stats().active).to.equal(0);
   });

   describe('request cancellation while queued', () => {
      it('removes an aborted waiter and clears its timer while every slot is still held', async () => {
         const gate = createGate({ limit: 2, maxWaitMs: 5000 });
         const holders = [deferred(), deferred()];
         const held = holders.map(h => gate.run(() => h.promise));
         const controller = new AbortController();
         let ran = false;
         const cleared = [], clearTimeoutOriginal = global.clearTimeout;
         global.clearTimeout = timer => { cleared.push(timer); return clearTimeoutOriginal(timer); };
         try {
            const abandoned = gate.run(() => { ran = true; }, { signal: controller.signal }).catch(e => e);
            await tick();
            expect(gate.stats()).to.deep.equal({ active: 2, waiting: 1, limit: 2 });
            controller.abort();
            const error = await abandoned;
            expect(error).to.be.instanceOf(CancelledError);
            expect(cleared).to.have.length(1);
         } finally {
            global.clearTimeout = clearTimeoutOriginal;
         }
         // Both slots are still held: the queue drained on abort, not on release.
         expect(gate.stats()).to.deep.equal({ active: 2, waiting: 0, limit: 2 });
         holders.forEach(h => h.resolve());
         await Promise.all(held);
         await tick();
         expect(ran).to.equal(false);
         expect(gate.stats()).to.deep.equal({ active: 0, waiting: 0, limit: 2 });
      });

      it('keeps arrival order for the waiters around an aborted one', async () => {
         const gate = createGate({ limit: 1, maxWaitMs: 5000 });
         const holder = deferred(), controller = new AbortController(), started = [];
         const held = gate.run(() => holder.promise);
         const first = gate.run(() => { started.push('first'); });
         const middle = gate.run(() => { started.push('middle'); }, { signal: controller.signal }).catch(e => e);
         const last = gate.run(() => { started.push('last'); });
         await tick();
         controller.abort();
         expect(await middle).to.be.instanceOf(CancelledError);
         holder.resolve();
         await Promise.all([held, first, last]);
         expect(started).to.deep.equal(['first', 'last']);
         expect(gate.stats()).to.deep.equal({ active: 0, waiting: 0, limit: 1 });
      });

      it('rejects an already-aborted signal without queueing or taking a slot', async () => {
         const gate = createGate({ limit: 1, maxWaitMs: 5000 });
         const controller = new AbortController();
         controller.abort();
         let ran = false;
         const error = await gate.run(() => { ran = true; }, { signal: controller.signal }).catch(e => e);
         expect(error).to.be.instanceOf(CancelledError);
         expect(ran).to.equal(false);
         expect(gate.stats()).to.deep.equal({ active: 0, waiting: 0, limit: 1 });
      });

      it('still refuses a connected waiter with 503 on timeout, and ignores a later abort', async () => {
         const gate = createGate({ limit: 1, maxWaitMs: 30 });
         const holder = deferred(), controller = new AbortController();
         const held = gate.run(() => holder.promise);
         const refused = await gate.run(() => 'never', { signal: controller.signal }).catch(e => e);
         expect(refused).to.include({ statusCode: 503, code: 'REPORT_BUSY' });
         controller.abort();
         holder.resolve();
         await held;
         expect(gate.stats()).to.deep.equal({ active: 0, waiting: 0, limit: 1 });
      });

      it('does not cancel a computation that has already started', async () => {
         const gate = createGate({ limit: 1 });
         const controller = new AbortController();
         const job = deferred();
         const running = gate.run(() => job.promise, { signal: controller.signal });
         await tick();
         controller.abort();
         job.resolve('finished');
         expect(await running).to.equal('finished');
      });
   });
});

describe('Explain route behind the shared gate', () => {
   const EXPLAIN = '/explain/:customerID/:accountID/:userID';
   const original = explainService.explain;
   afterEach(() => { explainService.explain = original; });
   const signals = [];
   const serve = () => {
      const layer = explainRouter.stack.find(l => l.route && l.route.path === EXPLAIN && l.route.methods.get);
      const app = express();
      app.set('db', {});
      app.use(requestSignal);
      app.get(EXPLAIN, (req, res, next) => { signals.push(req.signal); req.user = { user_id: 3, account_id: 9001, access_level: 'admin' }; next(); }, layer.route.stack.at(-1).handle);
      return app;
   };

   it('runs two Explains at once; a third waits for a slot and then answers', async () => {
      const calls = [];
      explainService.explain = (db, accountId, customerId) => { const d = deferred(); calls.push(d); return d.promise.then(() => ({ customerId, timeline: [], issues: [] })); };
      const app = serve();
      const responses = [7, 8, 9].map(customer => request(app).get(`/explain/${customer}/9001/3`).then(r => r));
      await until(() => calls.length === 2 && heavyReports.stats().waiting === 1);
      expect(heavyReports.stats()).to.include({ active: 2, waiting: 1 });
      calls[0].resolve();
      await until(() => calls.length === 3);
      calls[1].resolve(); calls[2].resolve();
      const answered = await Promise.all(responses);
      expect(answered.map(r => [r.status, r.body.customerId])).to.deep.equal([[200, 7], [200, 8], [200, 9]]);
      expect(heavyReports.stats()).to.include({ active: 0, waiting: 0 });
   });

   it('drops an Explain that disconnected while queued, with both slots still held, and never starts it', async () => {
      signals.length = 0;
      const calls = [], jobs = [], clients = [], sockets = new Set();
      let released = false;
      explainService.explain = (db, accountId, customerId) => {
         calls.push(customerId);
         if (released) return Promise.resolve({ customerId });
         const d = deferred(); jobs.push(d);
         return d.promise.then(() => ({ customerId }));
      };
      const server = serve().listen(0);
      server.on('connection', socket => { sockets.add(socket); socket.once('close', () => sockets.delete(socket)); });
      const get = customer => { const test = request(`http://127.0.0.1:${server.address().port}`).get(`/explain/${customer}/9001/3`); clients.push(test); return test; };
      try {
         const held = [7, 8].map(customer => get(customer).then(r => r));
         await until(() => calls.length === 2);
         const queued = get(9);
         queued.then(() => {}, () => {}); // starts the request; with SuperAgent 3.8.3 its promise may never settle after abort()
         await until(() => heavyReports.stats().waiting === 1);
         queued.abort();
         // The server-side signal is the observable: no slot is released before the waiter leaves the queue.
         await until(() => signals.at(-1).aborted);
         await until(() => heavyReports.stats().waiting === 0);
         expect(heavyReports.stats()).to.include({ active: 2, waiting: 0 });
         expect(calls).to.deep.equal([7, 8]);
         jobs.forEach(job => job.resolve());
         const answered = await Promise.all(held);
         expect(answered.map(r => r.status)).to.deep.equal([200, 200]);
         await until(() => heavyReports.stats().active === 0);
         expect(calls).to.deep.equal([7, 8]);
      } finally {
         // A failed assertion must not leave the shared gate held for the tests after this one.
         released = true;
         jobs.forEach(job => job.resolve());
         clients.forEach(test => { try { test.abort(); } catch (e) { /* already finished */ } });
         sockets.forEach(socket => socket.destroy());
         server.close();
         await until(() => heavyReports.stats().active === 0 && heavyReports.stats().waiting === 0, 2000).catch(() => {});
      }
   });

   it('answers 503 with Retry-After to a connected waiter whose queue wait runs out, while both slots are held', async () => {
      const calls = [], jobs = [], runOriginal = heavyReports.run;
      let released = false;
      explainService.explain = (db, accountId, customerId) => {
         calls.push(customerId);
         if (released) return Promise.resolve({ customerId });
         const d = deferred(); jobs.push(d);
         return d.promise.then(() => ({ customerId }));
      };
      heavyReports.run = (fn, options) => runOriginal(fn, { ...options, maxWaitMs: 50 });
      try {
         const app = serve();
         const held = [7, 8].map(customer => request(app).get(`/explain/${customer}/9001/3`).then(r => r));
         await until(() => calls.length === 2);
         const res = await request(app).get('/explain/9/9001/3');
         expect(res.status).to.equal(503);
         expect(res.headers['retry-after']).to.equal('1');
         expect(res.body.message).to.match(/busy/);
         expect(calls).to.deep.equal([7, 8]);
         jobs.forEach(job => job.resolve());
         await Promise.all(held);
      } finally {
         heavyReports.run = runOriginal;
         released = true;
         jobs.forEach(job => job.resolve());
         await until(() => heavyReports.stats().active === 0 && heavyReports.stats().waiting === 0, 2000).catch(() => {});
      }
   });

   it('answers 503 with Retry-After when the service reports a busy server', async () => {
      explainService.explain = async () => {
         const err = new Error('The server is busy with other reports. Please retry in a few seconds.');
         Object.assign(err, { statusCode: 503, retryAfter: 5 });
         throw err;
      };
      const res = await request(serve()).get('/explain/7/9001/3');
      expect(res.status).to.equal(503);
      expect(res.headers['retry-after']).to.equal('5');
      expect(res.body.message).to.match(/busy/);
   });

   it('refuses invalid input before queueing', async () => {
      explainService.explain = async () => { throw new Error('should not be reached'); };
      const res = await request(serve()).get('/explain/7/9001/3?entityId=abc');
      expect(res.status).to.equal(400);
      expect(heavyReports.stats()).to.include({ active: 0, waiting: 0 });
   });
});
