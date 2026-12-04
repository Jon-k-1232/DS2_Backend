'use strict';
const router = require('../../../src/endpoints/analytics/analytics-router');
const service = require('../../../src/endpoints/analytics/analytics-service');

describe('Billing Performance detail pages', () => {
   const path = '/billingPerformance/:accountID/:userID';
   const get = router.stack.find(layer => layer.route?.path === path).route.stack[0].handle;
   const original = service.getBillingPerformance;
   afterEach(() => { service.getBillingPerformance = original; });

   async function read(query) {
      const res = { code: 200, status(code) { this.code = code; return this; }, send(body) { this.body = body; } };
      await get({ app: { get: () => null }, params: { accountID: 1 }, query }, res);
      return res;
   }

   it('bounds each grid independently and keeps whole-period totals on later pages', async () => {
      const ids = Array.from({ length: 53 }, (_, i) => i + 1);
      service.getBillingPerformance = async () => ({
         totals: { net_billed: 123 }, byEntity: [{ entity_id: 1, net_billed: 123 }],
         work: ids.map(work_id => ({ work_id })), cohorts: [{ invoice_id: 1 }],
         attribution: ids.map(work_id => ({ invoice_id: 1, work_id })), events: []
      });
      const first = (await read({})).body.billingPerformance;
      const second = (await read({ page: '2' })).body.billingPerformance;
      expect(first.work).to.have.length(50);
      expect(second.work.map(r => r.work_id)).to.deep.equal([3, 2, 1]);
      expect(second.attribution.map(r => r.work_id)).to.deep.equal([3, 2, 1]);
      expect(second.pagination.work).to.deep.equal({ page: 2, limit: 50, totalItems: 53, totalPages: 2 });
      expect(second.pagination.cohorts.totalItems).to.equal(1);
      expect(second.cohorts).to.deep.equal([]);
      expect(second.totals).to.deep.equal(first.totals);
      expect(second.byEntity).to.deep.equal(first.byEntity);
   });

   it('rejects invalid paging before reading the report', async () => {
      service.getBillingPerformance = () => { throw new Error('unexpected report read'); };
      expect((await read({ limit: 0 })).code).to.equal(400);
   });
});
