'use strict';
// The heavy-report gate (utils/heavyGate): at most two computations at once per process, the rest queue in order,
// and a waiter not started within its limit is refused with 503 + Retry-After. Explain uses the shared gate.
const express = require('express');
const request = require('supertest');
const { createGate, heavyReports } = require('../../../src/utils/heavyGate');
const explainRouter = require('../../../src/endpoints/accountAudit/explain/explain-router');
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
});

describe('Explain route behind the shared gate', () => {
   const EXPLAIN = '/explain/:customerID/:accountID/:userID';
   const original = explainService.explain;
   afterEach(() => { explainService.explain = original; });
   const serve = () => {
      const layer = explainRouter.stack.find(l => l.route && l.route.path === EXPLAIN && l.route.methods.get);
      const app = express();
      app.set('db', {});
      app.get(EXPLAIN, (req, res, next) => { req.user = { user_id: 3, account_id: 9001, access_level: 'admin' }; next(); }, layer.route.stack.at(-1).handle);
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

   it('answers 503 with Retry-After when the queue wait runs out', async () => {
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
