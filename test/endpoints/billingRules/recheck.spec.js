const { fixture, line } = require('./_fixture');
const { buildStubDb } = require('../billingReview/_stubDb');
const recheck = require('../../../src/endpoints/billingRules/recheck');

describe('recheck unbilled work', () => {
   it('uses the ledger update, lists foreign jobs, and continues after a missing work description', async () => {
      const account_id = line.accountId;
      const rows = [1,2,3,4].map(transactionId => ({transactionId, customerId:6, date:'2026-09-01', amount:'14.00',
         reasons:transactionId === 1 ? ['Job: Annual is not billable'] : ['Unlisted work'], wrong:transactionId === 2}));
      const tables = fixture([],false)._store;
      tables.users = [{ account_id, user_id:8 }];
      tables.customer_jobs[0].customer_id = 6;
      tables.customer_transactions = rows.map(r => ({account_id, transaction_id:r.transactionId, customer_id:6,
         customer_job_id:3, logged_for_user_id:8, general_work_description_id:r.transactionId === 3 ? null : 2,
         transaction_date:r.date, total_transaction:r.amount, is_transaction_billable:true, retainer_id:null}));
      const db = buildStubDb(tables, (sql, bindings) => {
         if (!sql.includes('WITH lines AS')) return;
         expect(sql).to.include('x.customer_invoice_id IS NULL AND x.is_transaction_billable');
         for (const owner of ['j','c']) expect(sql).to.include(owner + '.billing_entity_id IS DISTINCT FROM l.entity_id');
         expect(sql).to.include("WHEN j.is_billable=false THEN concat('Job: ',COALESCE(t.job_description,concat('#',j.customer_job_id)),' is not billable')");
         expect(sql).to.include('AND COALESCE(x.billing_entity_id, xe_s.billing_entity_id, xe_a.billing_entity_id, xe_r.billing_entity_id)=?');
         // bindings: accountId, internal client ids, [transactionId], entityId
         expect(Array.isArray(bindings[1])).to.equal(true);
         expect(sql).to.include('NOT (x.customer_id = ANY(?::int[]))');
         expect(sql).to.include("concat('Tracker business '");
         return { rows: bindings.length === 3 ? rows : rows.filter(r => r.transactionId === bindings[2]) };
      });
      const run = dryRun => recheck(db,account_id,8,{dryRun,entityId:1,reason:'Rules updated'});
      const preview = await run(true);
      expect(preview[1].reasons).to.deep.equal(['Unlisted work','Job belongs to another business']);
      expect(preview[1].wrongBusiness).to.equal(true);
      expect(preview[0]).to.deep.equal({transactionId:1,customerId:6,date:'2026-09-01',amount:14,wrongBusiness:false,reasons:['Job: Annual is not billable']});
      expect(db._store.customer_transactions).to.deep.equal(tables.customer_transactions);
      const results = await run(false);
      expect(results.map(r => r.applied)).to.deep.equal([true,false,false,true]);
      expect(results[2].error).to.equal('Work description not found in this account.');
      expect(db._store.customer_transactions).to.deep.equal(tables.customer_transactions.map((t,i) =>
         ({ ...t,is_transaction_billable:i === 1 || i === 2 })));
   });
});
