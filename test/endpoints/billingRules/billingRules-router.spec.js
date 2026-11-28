const router = require('../../../src/endpoints/billingRules/billingRules-router');
const { requireAdmin, requireManagerOrAdmin } = require('../../../src/endpoints/auth/jwt-auth');
const { fixture } = require('./_fixture');

describe('billing rules router', () => {
   for (const layer of router.stack.filter(l => l.route)) {
      it('guards ' + Object.keys(layer.route.methods)[0] + ' ' + layer.route.path, () => {
         expect(layer.route.stack[0].handle.allowedRoles).to.deep.equal((layer.route.methods.get ? requireManagerOrAdmin : requireAdmin).allowedRoles);
      });
   }
   for (const [path, body, status] of [
      ['/:accountID/:userID', { entityId: 1, subjectKind: 'bad', subjectId: 2, isBillable: true, reason: 'Valid' }, 400],
      ['/:accountID/:userID', { entityId: 1, subjectKind: 'work_description', subjectId: 2, isBillable: 'false', reason: 'Valid' }, 400],
      ['/:accountID/:userID', { entityId: 1, subjectKind: 'work_description', subjectId: 20, isBillable: null, reason: 'Valid' }, 404],
      ['/entity/:accountID/:userID', { entityId: 1, billUnlistedWork: false, reason: 'xx' }, 400],
      ['/entity/:accountID/:userID', { entityId: 1, reason: 'Valid' }, 400],
      ['/entity/:accountID/:userID', { entityId: 1, defaultJobTypeId: 'abc', reason: 'Valid' }, 400],
      ['/entity/:accountID/:userID', { entityId: 1, billUnlistedWork: 'no', defaultJobTypeId: null, reason: 'Valid' }, 400],
      ['/category/:accountID/:userID', { categoryId: 5, billingEntityId: '', reason: 'Valid' }, 400],
      ['/category/:accountID/:userID', { categoryId: 5, billingEntityId: 99, reason: 'Valid' }, 404]
   ]) {
      it('refuses ' + JSON.stringify(body) + ' without changing rows', async () => {
         const db = fixture(), before = structuredClone(db._store);
         const req = { params: { accountID: '9001', userID: '7' }, user: { user_id: 7 }, body, app: { get: () => db } };
         const res = { status(n) { this.code = n; return this; }, send(value) { this.body = value; } };
         const layer = router.stack.find(l => l.route?.methods.put && l.route.path === path);
         await layer.route.stack[1].handle(req, res);
         expect(res.code).to.equal(status);
         expect(res.body.status).to.equal(status);
         expect(db._store).to.deep.equal(before);
      });
   }
});
