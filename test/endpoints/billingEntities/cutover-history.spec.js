'use strict';
const assert=require('assert').strict;
const {buildStubDb}=require('../billingReview/_stubDb');
const {apply}=require('../../../src/endpoints/billingEntities/cutover');

describe('opening split after receipt activity',()=>{
   const base={account_id:1,customer_id:2};
   const sourceHash='a'.repeat(64);
   const args={accountId:1,actorId:7,key:'10000000-0000-4000-8000-000000000005',body:{
      reason:'Assign opening debt',positions:[{positionId:5,sourceHash,slices:[{entityId:4,amount:100}]}]
   }};
   function fixture(table,rows){
      return buildStubDb({
         customers:[base],
         billing_cutover_positions:[{...base,billing_entity_id:3,position_id:5,source_root_id:8,source_snapshot_id:8,source_sha256:sourceHash,opening_amount:'100.00'}],
         'public.customer_invoices':[{...base,customer_invoice_id:8,source_hash:sourceHash}],
         'public.billing_entities':[{account_id:1,billing_entity_id:4,active:true}],
         [table]:rows
      });
   }
   for(const table of ['payment_receipts','ar_derivations']){
      for(const entityId of [3,4])it(`refuses ${table} in affected business ${entityId} before writing the split`,async()=>{
         const db=fixture(table,[{...base,billing_entity_id:entityId}]);
         await assert.rejects(apply(db,args),e=>e.statusCode===409 && /invoice correction.*credit transfer/.test(e.message));
         for(const name of ['billing_cutovers','billing_cutover_allocations','financial_requests'])assert.equal((await db(name)).length,0);
      });
   }
   it('refuses a target business with a self-parent statement',async()=>{
      const db=fixture('payment_receipts',[]);
      await db('public.customer_invoices').insert({...base,billing_entity_id:4,customer_invoice_id:12,parent_invoice_id:12});
      await assert.rejects(apply(db,args),e=>e.statusCode===409 && /new invoices/.test(e.message));
      assert.equal((await db('financial_requests')).length,0);
   });
   it('accepts unrelated activity and replays the committed split after a receipt',async()=>{
      const db=fixture('payment_receipts',[{...base,billing_entity_id:9},{...base,billing_entity_id:3,customer_id:9},{...base,billing_entity_id:4,account_id:9}]);
      const response=await apply(db,args);
      assert.equal(response.allocations.length,1);
      await db('payment_receipts').insert({...base,billing_entity_id:4});
      assert.deepEqual(await apply(db,args),response);
      assert.equal((await db('billing_cutover_allocations')).length,1);
   });
});
