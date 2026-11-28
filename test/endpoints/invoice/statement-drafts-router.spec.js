'use strict';
const express = require('express');
const request = require('supertest');
const service = require('../../../src/endpoints/invoice/statementDrafts/service');
const router = require('../../../src/endpoints/invoice/statementDrafts/router');

// The route's own handler (after the auth guards), served over real HTTP so an
// invalid status code fails the way it would in production.
function serve(path) {
   const layer = router.stack.find(l => l.route && l.route.path === path);
   const app = express();
   app.set('db', {});
   app.post('/:draftId/:accountID/:userID', (req, res, next) => { req.user = { user_id: 7 }; next(); }, express.json(), layer.route.stack[layer.route.stack.length - 1].handle);
   return app;
}

describe('statement drafts router responses', () => {
   const original = { transition: service.transition, send: service.send };
   afterEach(() => Object.assign(service, original));

   for (const [action, status] of [['approve', 'approved'], ['discard', 'discarded']]) {
      it(`a successful ${action} answers 200 with the draft, whose status is "${status}"`, async () => {
         service.transition = async (db, accountId, actor, draftId, next) => ({ draftId: Number(draftId), customerId: 3, status: next, total: 120 });
         const res = await request(serve(`/:draftId/${action}/:accountID/:userID`)).post('/5/9001/7').send({ reason: 'Not needed' });
         expect(res.status).to.equal(200);
         expect(res.body).to.include({ draftId: 5, status });
      });
   }

   it('send keeps its numeric batch status (409 when nothing was sent)', async () => {
      service.send = async () => ({ status: 409, drafts: [{ draftId: 5, status: 'refused' }] });
      const res = await request(serve('/send/:accountID/:userID')).post('/x/9001/7').send({ draftIds: [5] });
      expect(res.status).to.equal(409);
      expect(res.body.drafts[0].status).to.equal('refused');
   });
});

describe('statement drafts router: open drafts list', () => {
   const original = service.listOpen;
   afterEach(() => { service.listOpen = original; });
   it('GET answers 200 with the open drafts of the requested business', async () => {
      let asked;
      service.listOpen = async (db, accountId, entityId) => { asked = [accountId, entityId]; return [{ draftId: 5, status: 'approved', total: 120 }]; };
      const layer = router.stack.find(l => l.route && l.route.path === '/:accountID/:userID' && l.route.methods.get);
      const app = express();
      app.set('db', {});
      app.get('/:accountID/:userID', (req, res, next) => { req.user = { user_id: 7 }; next(); }, layer.route.stack[layer.route.stack.length - 1].handle);
      const res = await request(app).get('/9001/7?entityId=2');
      expect(res.status).to.equal(200);
      expect(res.body).to.deep.equal({ drafts: [{ draftId: 5, status: 'approved', total: 120 }] });
      expect(asked).to.deep.equal([9001, '2']);
   });
});
