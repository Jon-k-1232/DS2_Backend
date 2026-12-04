'use strict';
const assert = require('assert').strict;
const { buildStubDb } = require('../billingReview/_stubDb');
const { post } = require('../../../src/endpoints/payments/legacy-posting');
const scope = require('../../../src/endpoints/billingEntities/entity-context');

describe('legacy posting idempotency', () => {
   const key = '10000000-0000-4000-8000-000000000005';
   const client = { account_id: 1, customer_id: 2 };
   for (const kind of ['payment', 'writeOff']) {
      it(`replays a committed ${kind} between header and body without repeating the posting`, async () => {
         const db = buildStubDb({ customers: [client], 'public.billing_entities': [{ account_id: 1, billing_entity_id: 3, active: true }] });
         const req = { params: { accountID: '1' }, user: { user_id: 5 }, get: () => key, body: {} };
         let calls = 0;
         const run = (amount = 10, fail = false) => scope.run(3, () => post(db, req, kind, { amount }, 2, async trx => {
            assert.equal(trx.isTransaction, true);
            await trx('postings').insert({ id: ++calls, amount });
            if (fail) throw new Error('posting failed');
            return { id: calls, amount };
         }));
         await assert.rejects(run(10, true), /posting failed/);
         const original = await run();
         req.get = () => undefined;
         req.body.idempotencyKey = key;
         assert.deepEqual(await run(), original);
         await assert.rejects(run(20), { statusCode: 409 });
         assert.deepEqual(await db('postings'), [original]);
         assert.equal((await db('financial_requests')).length, 1);
         req.body.idempotencyKey = [key];
         await assert.rejects(run(), { statusCode: 400 });
         delete req.body.idempotencyKey;
         assert.notDeepEqual(await run(), original);
      });
   }
});
