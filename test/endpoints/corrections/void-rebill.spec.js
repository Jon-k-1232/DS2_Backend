'use strict';
const assert=require('assert').strict;
const rebill=require('../../../src/endpoints/corrections/void-rebill');
const service=require('../../../src/endpoints/corrections/corrections-service');
const {buildStubDb}=require('../billingReview/_stubDb');

const scope={accountId:1,customerId:2,entityId:3},date='2025-01-10';
const parent={account_id:1,customer_id:2,billing_entity_id:3,customer_invoice_id:4,
 parent_invoice_id:null,invoice_date:date,remaining_balance_on_invoice:'7.50'};
const app={application_id:5,obligation_id:6,carrying_invoice_id:4,amount:'5.00',
 effective_date:date,direction:1,source_kind:'legacy_writeoff',receipt_id:null,credit_id:null};

describe('void and rebill application funding',()=>{
 it('previews $1 due after cancelling a $5 write-off on $7.50',async()=>{
  const db=buildStubDb({'public.customer_invoices':[parent],'public.billing_entities':[{account_id:1,billing_entity_id:3}]});
  const {position,usable}=service;
  try{
   service.position=async()=>({originalCents:750,remainingCents:750,openCents:250,memos:[],
    obligations:[{obligation_id:6}],state:{billedCents:250,applications:[app],credits:[]}});
   service.usable=async()=>{};
   const {impact}=await rebill.preview(db,{accountId:1,invoiceId:4,body:{entityId:3,
    replacementEntityId:3,date,reason:'Correct charge',lines:[{description:'Work',amount:'1.00'}]}});
   assert.equal(impact.replacementBalance,'1.00');
   assert.equal(impact.releasedReceiptCredit,'0.00');
   assert.equal(impact.creditApplied,'0.00');
  }finally{Object.assign(service,{position,usable});}
 });

 // Write-offs are cancelled with the voided charge; every cash source still becomes credit.
 for(const [kind,receiptId,expected] of [['legacy_writeoff',null,'cancelled'],['legacy_payment',null,'statement_credit'],['legacy_pending_payment',null,'statement_credit'],['retainer_draw',null,'statement_credit'],['receipt',9,'held_receipt']]){
  it(`reverses ${kind} and ${expected==='cancelled'?'creates no credit':`keeps it as ${expected}`}`,async()=>{
   const original={...app,source_kind:kind,receipt_id:receiptId,compatibility_writeoff_id:kind==='legacy_writeoff'?11:null};
   const child={...parent,customer_invoice_id:7,parent_invoice_id:4,remaining_balance_on_invoice:'2.50'};
   const db=buildStubDb({customer_invoices:[parent,child],ar_applications:[original],client_credit_lots:[]});
   const lot=await rebill.release(db,scope,original,{date,why:'Correct charge'},8,10);
   const rows=db._store;
   assert.deepEqual(rows.ar_applications.map(a=>a.direction),[1,-1]);
   assert.equal(rows.ar_applications[1].reversal_of,original.application_id);
   if(expected==='cancelled'){
    assert.equal(lot,null);
    assert.deepEqual(rows.client_credit_lots,[]);
    assert.equal(rows.correction_postings[0].amount,'5.00');
    assert.equal(rows.customer_invoices[2].remaining_balance_on_invoice,7.50);
   }else{
    assert.deepEqual(rows.client_credit_lots.map(l=>[l.kind,l.amount]),[[expected,'5.00']]);
    if(receiptId){
     assert.equal(lot.origin_receipt_id,receiptId);
     assert.equal(rows.correction_postings[0].amount,'5.00');
    }else{
     assert.equal((rows.correction_postings || []).length,0);
    }
   }
  });
 }
});
