'use strict';
const assert = require('assert').strict;
const { buildStubDb } = require('../billingReview/_stubDb');
const service = require('../../../src/endpoints/invoice/statementDrafts/service');
const scope = require('../../../src/endpoints/billingEntities/entity-context');

describe('statement draft business selection', () => {
   const key = '10000000-0000-4000-8000-000000000001';
   const draft = { account_id: 1, customer_id: 5, billing_entity_id: 3, draft_id: 8, status: 'sent', totals: { preview: { invoiceTotal: 10 } } };
   const fixture = () => buildStubDb({ statement_drafts: [draft, { ...draft, draft_id: 9, billing_entity_id: 4 }] });
   const send = (db, ids) => scope.run(3, () => service.send(db, 1, 2, ids, key));

   it('rejects a mixed selection before reserving any draft or replaying a different business', async () => {
      const db = fixture();
      await assert.rejects(send(db, [8, 9]), { statusCode: 404 });
      assert.equal((await db('financial_requests')).length, 0);
      assert.equal((await send(db, [8])).status, 200);
      await assert.rejects(scope.run(4, () => service.send(db, 1, 2, [8], key)), { statusCode: 404 });
   });

   for (const status of ['approved','discarded','sent']) {
      it(`rechecks the locked row before marking it ${status}`, async () => {
         const db = fixture();
         const transaction = db.transaction;
         let count = 0;
         db.transaction = async fn => {
            if (++count === (status === 'sent' ? 2 : 1)) db._store.statement_drafts[0].billing_entity_id = 4;
            return transaction(fn);
         };
         const action = () => status === 'sent' ? send(db, [8]) :
            service.transition(db, 1, 2, 8, status, 'Remove duplicate');
         await assert.rejects(scope.run(3, action), { statusCode: 404 });
         assert.equal((await db('financial_requests')).filter(r => r.operation.endsWith('/8')).length, 0);
      });
   }
});
