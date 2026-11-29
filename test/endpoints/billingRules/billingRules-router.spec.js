const router = require('../../../src/endpoints/billingRules/billingRules-router');
const { requireAdmin, requireManagerOrAdmin } = require('../../../src/endpoints/auth/jwt-auth');
const { fixture } = require('./_fixture');

describe('billing rules router', () => {
   for (const layer of router.stack.filter(l => l.route)) {
      it('guards ' + Object.keys(layer.route.methods)[0] + ' ' + layer.route.path, () => {
         expect(layer.route.stack[0].handle.allowedRoles).to.deep.equal((layer.route.methods.get ? requireManagerOrAdmin : requireAdmin).allowedRoles);
      });
   }
   it('saves a scoped, reasoned five-minute setting and reads it back for an admin', async () => {
      const reasons = [];
      const db = fixture([], true, (sql, bindings) => {
         if (sql.includes("set_config('app.audit_reason'")) reasons.push(bindings);
      });
      db._store.billing_entities.push({ account_id: 9001, billing_entity_id: 2, billing_increment_minutes: 15 });
      const req = { params: { accountID: '9001', userID: '7' }, user: { user_id: 7, access_level: 'Admin' },
         app: { get: () => db }, query: { entityId: 1 }, body: { entityId: 1, billingIncrementMinutes: 5, reason: 'Use five minutes' } };
      const res = { send(value) { this.body = value; } };
      const put = router.stack.find(l => l.route?.methods.put && l.route.path.startsWith('/entity/'));
      const get = router.stack.find(l => l.route?.methods.get);
      await put.route.stack[1].handle(req, res);
      expect(res.body).to.include({ billing_increment_minutes: 5, billing_entity_id: 1 });
      expect(reasons).to.deep.include(['Use five minutes', 'Use five minutes']);
      await get.route.stack[1].handle(req, res);
      expect(res.body.entity.billing_increment_minutes).to.equal(5);
      expect(res.body.entities.find(e => e.billing_entity_id === 2).billing_increment_minutes).to.equal(15);
      req.user.access_level = 'Manager';
      await get.route.stack[1].handle(req, res);
      expect(res.body.entity).not.to.have.property('billing_increment_minutes');
   });
   it('includes the increment in the manager-facing transaction form business list', async () => {
      const list = require('../../../src/endpoints/billingEntities/entities-router').stack.find(l => l.route?.path === '/' && l.route.methods.get);
      expect(list.route.stack[0].handle.allowedRoles).to.deep.equal(requireManagerOrAdmin.allowedRoles);
      const db = fixture();
      db._store['public.billing_entities'] = [{ account_id: 9001, billing_entity_id: 2, billing_increment_minutes: 5 }];
      const req = { user: { access_level: 'Manager', account_id: 9001 }, app: { get: () => db } };
      const res = { send(value) { this.body = value; } };
      await list.route.stack[1].handle(req, res);
      expect(res.body.entities[0]).to.include({ billing_entity_id: 2, billing_increment_minutes: 5 });
   });
   for (const [path, body, status] of [
      ['/:accountID/:userID', { entityId: 1, subjectKind: 'bad', subjectId: 2, isBillable: true, reason: 'Valid' }, 400],
      ['/:accountID/:userID', { entityId: 1, subjectKind: 'work_description', subjectId: 2, isBillable: 'false', reason: 'Valid' }, 400],
      ['/:accountID/:userID', { entityId: 1, subjectKind: 'work_description', subjectId: 20, isBillable: null, reason: 'Valid' }, 404],
      ['/entity/:accountID/:userID', { entityId: 1, billUnlistedWork: false, reason: 'xx' }, 400],
      ['/entity/:accountID/:userID', { entityId: 1, reason: 'Valid' }, 400],
      ['/entity/:accountID/:userID', { entityId: 1, billingIncrementMinutes: 7, reason: 'Valid' }, 400],
      ['/entity/:accountID/:userID', { entityId: 1, billingIncrementMinutes: '5', reason: 'Valid' }, 400],
      ['/entity/:accountID/:userID', { entityId: 1, billingIncrementMinutes: 5 }, 400],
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
