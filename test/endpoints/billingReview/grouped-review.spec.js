const { buildStubDb, caught } = require('./_stubDb');
const held = require('../../../src/endpoints/billingReview/held-groups');
const bulk = require('../../../src/endpoints/billingReview/bulk-review');
const service = require('../../../src/endpoints/billingReview/billingReview-service');
const { ruleError } = require('../../../src/endpoints/payments/ledger-helpers');

const key = '08000000-0000-4000-8000-000000000001';
const body = { action: 'post_not_billable', payload: {}, reason: 'Reviewed together', entryIds: [1,2,3] };
const eligible = { ready: true, resolved: true, can_create: true, only_billability: true,
   concrete_correction: true, rule_blocks: true };

describe('grouped work review', () => {
   it('keeps unrelated holds manual even with a rule block and resolved IDs', () => {
      for (const hold_reason of ['low_ai_confidence','employee_not_matched','bedrock_error','missing_required_field',
         'missing_current_year_job','transaction_deleted','ambiguous_customer_match','judge_unavailable','unknown']) {
         expect(held.selectAction({ ...eligible, hold_reason })).to.equal('assign_client');
      }
      const select = (reason, facts) => held.selectAction({ ...eligible, hold_reason: reason, ...facts });
      expect(select('no_matching_job', { can_create: false })).to.equal('assign_client');
      expect(select('no_matching_job', {})).to.equal('create_job_and_post');
      expect(select('judge_disagreed', {})).to.equal('post_not_billable');
      expect(select('judge_disagreed', { only_billability: false })).to.equal('post_as_suggested');
      expect(select('judge_disagreed', { only_billability: false, concrete_correction: false })).to.equal('assign_client');
      expect(select('not_billable', { resolved: false })).to.equal('assign_client');
   });

   it('aggregates by reason and action payload, counting past the ID cap', async () => {
      const ids = Array.from({length:200}, (_, i) => i + 1);
      const db = buildStubDb({}, (sql, bindings) => {
         expect(bindings).to.deep.equal([9001,7]);
         expect(sql).to.include('GROUP BY hold_reason,action,payload');
         expect(sql).to.include('(array_agg(entry_id ORDER BY entry_id))[1:200]');
         expect(sql).to.include("ready AND hold_reason='judge_disagreed' AND only_billability");
         for (const field of ['customer','job','work_type']) expect(sql).to.include("d#>>'{fields," + field + "}'='ok'");
         return { rows: [5,6].map(jobTypeId => ({ hold_reason:'no_matching_job', action:'create_job_and_post',
            payload:{ jobTypeId }, count:201, minutes:'2010', amount:'402', ids })) };
      });
      const groups = await held.list(db, 9001, 7);
      expect(groups[0].key).not.to.equal(groups[1].key);
      expect(groups[0]).to.include({ label:'No matching job', count:201, minutes:2010, amountEstimate:402 });
      expect(groups[0].entryIds).to.deep.equal(ids);
      expect(groups[0].suggestedAction).to.deep.equal({ type:'create_job_and_post', payload:{jobTypeId:5}, label:'Create job and post' });
   });

   it('groups unprocessed rows with no hold reason as "Not processed yet", for individual review', async () => {
      const db = buildStubDb({}, sql => {
         expect(sql).to.include("coalesce(e.hold_reason,'not_processed') AS hold_reason");
         expect(sql).to.include('NOT e.is_processed AND NOT e.is_deleted');
         expect(sql).to.not.include('e.hold_reason IS NOT NULL');
         return { rows: [{ hold_reason: 'not_processed', action: 'assign_client', payload: {},
            count: 2, minutes: '90', amount: null, ids: [4, 5] }] };
      });
      const [group] = await held.list(db, 9001, null);
      expect(group).to.include({ holdReason: 'not_processed', label: 'Not processed yet', count: 2, minutes: 90 });
      expect(group.entryIds).to.deep.equal([4, 5]);
      expect(group.suggestedAction).to.deep.equal({ type: 'assign_client', payload: {}, label: 'Review individually' });
   });

   it('never offers a bulk action for an unprocessed row, whatever its stored facts say', () => {
      expect(held.selectAction({ ...eligible, hold_reason: 'not_processed' })).to.equal('assign_client');
   });

   it('routes held groups and bulk through Manager+, and recheck through Admin', async () => {
      const app = require('../../../src/app');
      const review = require('../../../src/endpoints/billingReview/billingReview-router');
      const rules = require('../../../src/endpoints/billingRules/billingRules-router');
      const auth = require('../../../src/endpoints/auth/auth-service');
      const { verifyJwt, getUserRoleByEmail } = auth;
      auth.verifyJwt = () => ({sub:'fixture'});
      try {
         for (const [method, path, router, role] of [
            ['GET','/held-groups',review,'user'], ['POST','/bulk',review,'user'], ['POST','/recheck',rules,'manager']
         ]) {
            const url = path + '/9001/7';
            const req = { method, url, app, user:{account_id:9001,user_id:7}, get:() => 'Bearer fixture' };
            auth.getUserRoleByEmail = async () => ({access_level:role});
            const status = await new Promise((resolve, reject) => {
               const res = {status(n) { this.code=n; return this; },json() { resolve(this.code); }};
               if (router === rules) return router.handle(req,res,() => reject(Error('Missing recheck guard')));
               const layers = app._router.stack.filter(l => l.match('/billing-review' + url));
               const index = layers.findIndex(l => l.handle.stack === router.stack);
               const guard = layers.slice(0,index).find(l => l.handle.allowedRoles?.includes('manager'));
               expect(index).to.be.greaterThan(-1);
               expect(router.stack.some(l => l.route?.methods[method.toLowerCase()] && l.match(url))).to.equal(true);
               guard.handle(req,res,() => reject(Error('Unexpected access')));
            });
            expect(status).to.equal(403);
         }
      } finally { Object.assign(auth, {verifyJwt,getUserRoleByEmail}); }
   });

   it('rejects malformed input before opening a transaction', async () => {
      for (const [k, changes] of [[null,{}],[key,{action:'assign_client'}],[key,{entryIds:[1,1]}],
         [key,{entryIds:Array(201).fill(1)}],[key,{reason:'x'}],[key,{payload:{customer_id:7}}]]) {
         expect((await caught(bulk(null,9001,7,null,k,{...body,...changes}))).statusCode).to.equal(400);
      }
   });

   it('rolls back a refusal, continues, and replays every stored outcome', async () => {
      const db = buildStubDb({}, (sql, bindings) => {
         if (sql.includes('WITH held AS')) return { rows: [{ ...eligible, hold_reason:'judge_disagreed', payload:{},
            customer_id:1, customer_job_id:4, general_work_description_id:5, matched_user_id:9 }] };
      });
      const original = service.reprocessHeldEntryWithOverrides;
      const calls = [];
      service.reprocessHeldEntryWithOverrides = async (trx, account, entry, overrides, actor, reason) => {
         calls.push(entry);
         expect(overrides.is_transaction_billable).to.equal(false);
         expect(reason).to.equal(body.reason);
         await trx('posted').insert({ entry });
         if (entry === 2) throw ruleError('Review required.',409);
         return { transactionId:entry + 100 };
      };
      try {
         const run = changes => bulk(db,9001,7,null,key,{ ...body,...changes });
         const results = await run({});
         expect(results.map(r => r.ok)).to.deep.equal([true,false,true]);
         expect(results[1]).to.deep.equal({entryId:2,ok:false,message:'Review required.'});
         expect(db._store.posted).to.deep.equal([{entry:1},{entry:3}]);
         expect(await run({})).to.deep.equal(results);
         expect(calls).to.deep.equal([1,2,3]);
         expect((await caught(run({reason:'Different reason'}))).statusCode).to.equal(409);
      } finally { service.reprocessHeldEntryWithOverrides = original; }
   });
});
