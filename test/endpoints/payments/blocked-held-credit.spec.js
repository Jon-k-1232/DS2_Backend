'use strict';
const assert=require('assert').strict;
const {buildStubDb}=require('../billingReview/_stubDb');
const ledger=require('../../../src/endpoints/payments/receipt-ledger');
const {append}=require('../../../src/endpoints/payments/receipt-finalize');
const {calculateInvoices}=require('../../../src/endpoints/invoice/createInvoice/invoiceCalculations/calculateInvoices');
const balances=require('../../../src/endpoints/billingEntities/balances');
const corrections=require('../../../src/endpoints/corrections/corrections-service');
const rebill=require('../../../src/endpoints/corrections/void-rebill');
const invoices=require('../../../src/endpoints/invoice/invoice-service');

const scope={accountId:1,customerId:2,entityId:3},base=ledger.base(scope);
const date='2020-01-01',created_at=date+'T12:00:00Z',cutoff='2020-01-03T12:00:00Z';
const lot={...base,created_at,effective_date:date,credit_id:'4',kind:'held_receipt',amount:'50.00',origin_receipt_id:'5'};
const work={...base,customer_job_id:8,is_transaction_billable:true,total_transaction:37.5,transaction_date:date};
const parent={...base,customer_invoice_id:10,invoice_number:'INV-10',invoice_date:date,due_date:date,total_charges:37.5,total_write_offs:0};
function fixture({kinds=['exception_flagged'],lots=[lot],tables={}}={}){
 const stub=buildStubDb({
  customers:[base],'public.billing_entities':[base],customer_transactions:[work],
  client_credit_lots:lots,ar_derivations:[{...base,created_at,as_of:date}],
  'public.receipt_events':kinds.map(kind=>({...base,billing_entity_id:9,receipt_id:'5',kind,effective_date:'2020-01-02',created_at:'2020-01-02T12:00:00Z'})),
  ...tables
 });
 // Supply the PostgreSQL defaults and raw reads used by these paths.
 function adapt(handle){
  const db=table=>{
   const query=handle(table);
   if(table==='rebill_links')query.orderByRaw=()=>query; // empty in this fixture
   const defaults={ar_obligations:{obligation_id:11},ar_applications:{application_id:12,direction:1},client_credit_events:{event_id:13}};
   if(defaults[table]){
    const insert=query.insert;
    query.insert=row=>insert({created_at,...defaults[table],...row});
   }
   return query;
  };
  db.raw=(sql,...args)=>{
   if(sql.includes('AS cutoff'))return {rows:[{cutoff}]};
   if(sql.startsWith('(SELECT created_at FROM public.customer_invoices'))return created_at;
   return handle.raw(sql,...args);
  };
  db.insert=handle.insert;
  db.transaction=fn=>handle.transaction(trx=>fn(adapt(trx)));
  return db;
 }
 return adapt(stub);
}
async function preview(db){
 const customerCreditLots=await ledger.creditLotsMany(db,{...scope,customerIds:[2]},{asOf:date});
 return calculateInvoices([{customer_id:2}],{lastInvoiceDateByCustomerID:{},customerOutstandingInvoices:{},customerPayments:{},
  customerRetainers:{},customerWriteOffs:{},customerTransactions:{2:[work]},customerCreditLots})[0];
}

describe('held credit from an origin receipt with an exception',()=>{
 for(const [label,kinds,lots,applied] of [
  ['flagged',['exception_flagged'],[lot],0],
  ['reversed but unresolved',['exception_flagged','reversed'],[lot],0],
  ['mixed funding',['exception_flagged'],[lot,{...lot,credit_id:'6',origin_receipt_id:'7',amount:'10.00'}],10],
  ['resolved',['exception_flagged','reversed','resolved_revision'],[lot],37.5]
 ])it(label+' agrees across balances, preview and finalization',async()=>{
  const db=fixture({kinds,lots}),detail=await preview(db),due=37.5-applied;
  assert.equal(detail.heldCreditApplied,applied);
  assert.equal(detail.invoiceTotal,due);
  const {totals}=await balances.list(db,1,2);
  assert.equal(totals.proposedCreditUse,applied);
  assert.equal(totals.proposedStatement,due);
  const result=await append(db,scope,{...parent,remaining_balance_on_invoice:due},detail,1);
  assert.equal(result.afterBilled,due.toFixed(2));
  const credits=await ledger.creditLots(db,scope);
  assert.equal(credits[0].availableCents,applied===37.5?1250:5000);
  if(lots.length===2)assert.equal(credits[1].availableCents,0);
 });

 it('rejects a stale credit budget without posting an application',async()=>{
  const db=fixture(),detail=await preview(db);
  await assert.rejects(db.transaction(trx=>append(trx,scope,{...parent,remaining_balance_on_invoice:0},{...detail,heldCreditApplied:37.5},1)),/Available credit changed/);
  assert.equal((await db('ar_applications')).length,0);
  assert.equal((await db('ar_obligations')).length,0);
 });

 it('rejects a refund of blocked funds',async()=>{
  const db=fixture(),{ledgerFingerprint}=await ledger.read(db,scope);
  await assert.rejects(corrections.refund(db,{accountId:1,actorId:1,creditId:4,key:'10000000-0000-4000-8000-000000000001',
   body:{entityId:3,amount:'1.00',method:'cash',reason:'Return funds',date,ledgerFingerprint}}),/Resolve the bounced-check exception/);
 });

 it('excludes unrelated blocked funds from a replacement statement',async()=>{
  const db=fixture({tables:{'public.customer_invoices':[parent],
   invoice_statement_members:[{account_id:1,table_name:'customer_invoices',record_id:10,invoice_id:10}],
   invoice_issues:[{account_id:1,invoice_id:10,invoice_number:'INV-10'}],
   ar_obligations:[{...base,obligation_id:11,original_invoice_id:10,created_at,effective_date:date,amount:'37.50',source_kind:'issued_charges'}]}});
  // This fixture has no pending compatibility payments or write-offs.
  const {getLastInvoiceMarkersByCustomerID,getPaymentsByCustomerID,getWriteOffsByCustomerID}=invoices;
  invoices.getLastInvoiceMarkersByCustomerID=async()=>({});
  invoices.getPaymentsByCustomerID=async()=>({});
  invoices.getWriteOffsByCustomerID=async()=>({});
  try{
   const {impact}=await rebill.preview(db,{accountId:1,invoiceId:10,body:{entityId:3,replacementEntityId:3,date,reason:'Correct charge',lines:[{description:'Work',amount:'37.50'}]}});
   assert.equal(impact.creditApplied,'0.00');
   assert.equal(impact.replacementBalance,'37.50');
  }finally{Object.assign(invoices,{getLastInvoiceMarkersByCustomerID,getPaymentsByCustomerID,getWriteOffsByCustomerID});}
 });
});
