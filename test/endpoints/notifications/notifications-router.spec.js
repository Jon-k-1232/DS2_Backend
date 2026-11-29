const express = require('express');
const router = require('../../../src/endpoints/notifications/notifications-router');
const service = require('../../../src/endpoints/notifications/notifications-service');

describe('GET /notifications/:accountID/:userID', () => {
   const original = service.listForUser;
   let app, calls;
   beforeEach(() => {
      calls = [];
      service.listForUser = async (db, accountId, userId, options) => {
         calls.push(options);
         return [];
      };
      app = express();
      app.use((req, res, next) => {
         req.user = { account_id: 1, user_id: 7, access_level: 'admin' };
         next();
      });
      app.use('/notifications', router);
   });
   afterEach(() => { service.listForUser = original; });

   it('rejects invalid limits or filters before reading notifications', async () => {
      for (const query of [{ limit: '-1' }, { limit: '0' }, { limit: 'abc' }, { limit: '1.1' },
         { limit: ['2', '3'] }, { unreadOnly: 'yes' }]) {
         const res = await supertest(app).get('/notifications/1/7').query(query);
         expect(res.status).to.equal(400);
         expect(res.body).to.have.all.keys('message');
      }
      expect(calls).to.be.empty;
   });

   it('rejects a malformed notification owner ID for a privileged reader', async () => {
      const res = await supertest(app).get('/notifications/1/abc').expect(400);
      expect(res.body).to.deep.equal({ message: 'Invalid userID.' });
      expect(calls).to.be.empty;
   });

   it('keeps the default limit and passes valid filter values', async () => {
      await supertest(app).get('/notifications/1/7').expect(200);
      await supertest(app).get('/notifications/1/7?limit=&unreadOnly=').expect(200);
      await supertest(app).get('/notifications/1/7?limit=200&unreadOnly=true').expect(200);
      expect(calls).to.deep.equal([{ limit: 30, unreadOnly: false }, { limit: 30, unreadOnly: false }, { limit: 200, unreadOnly: true }]);
   });

   it('caps a large positive limit at 200 in the query', async () => {
      service.listForUser = original;
      const query = {
         where() { return this; },
         orderBy() { return this; },
         limit(n) { calls.push(n); return this; },
         then(resolve) { resolve([]); }
      };
      app.set('db', Object.assign(() => query, { transaction: async work => work({ raw: async () => {} }) }));
      await supertest(app).get('/notifications/1/7?limit=2147483648').expect(200, { message: 'ok', notifications: [] });
      expect(calls).to.deep.equal([200]);
   });

   it('forwards invoice locks to the conflict handler without the query text', async () => {
      app.use((err, req, res, next) => res.status(409).json({ code: err.code, message: err.message }));
      for (const code of ['P0409', 'SENT_INVOICE_LOCKED']) {
         service.listForUser = async () => { throw Object.assign(new Error('select * from private_table - locked: part of sent invoice INV-1'), { code }); };
         const res = await supertest(app).get('/notifications/1/7').expect(409);
         expect(res.body).to.deep.equal({ code, message: 'locked: part of sent invoice INV-1' });
      }
   });

   it('hides unexpected service errors', async () => {
      service.listForUser = async () => { throw new Error('select * from private_table'); };
      const res = await supertest(app).get('/notifications/1/7').expect(500);
      expect(res.body).to.deep.equal({ message: 'Unable to load notifications.', status: 500 });
   });
});
