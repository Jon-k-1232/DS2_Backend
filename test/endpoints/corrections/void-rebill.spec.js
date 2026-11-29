'use strict';
const assert=require('assert').strict;
const rebill=require('../../../src/endpoints/corrections/void-rebill');
const service=require('../../../src/endpoints/corrections/corrections-service');
const invoices=require('../../../src/endpoints/invoice/invoice-service');
const {buildStubDb}=require('../billingReview/_stubDb');

const scope={accountId:1,customerId:2,entityId:3},date='2025-01-10';
const parent={account_id:1,customer_id:2,billing_entity_id:3,customer_invoice_id:4,
 parent_invoice_id:null,invoice_date:date,remaining_balance_on_invoice:'7.50'};
const app={application_id:5,obligation_id:6,carrying_invoice_id:4,amount:'5.00',
 effective_date:date,direction:1,source_kind:'legacy_writeoff',receipt_id:null,credit_id:null};

const noCash={payments:{paymentTotal:0,retainerPaymentTotal:0},retainers:{retainerTotal:0}};
const spec={total:100,lines:[{description:'Work',amount:'1.00',originalTransactionId:null}]};

async function previewWith(pendingWriteOffs,{held=[],payments=[],retainers=[],events=[],afterPreview}={}){
 const db=buildStubDb({'public.customer_invoices':[parent],'public.billing_entities':[{account_id:1,billing_entity_id:3}],
  customers:[{account_id:1,customer_id:2}]});
 const args={accountId:1,invoiceId:4,actorId:8,key:'10000000-0000-4000-8000-000000000001',
  body:{entityId:3,replacementEntityId:3,date,reason:'Correct charge',lines:spec.lines}};
 const {position,usable}=service,originals={};
 const reads=[];
 function mockRead(name,fn){originals[name]=invoices[name];invoices[name]=fn;}
 try{
  service.position=async()=>({originalCents:750,remainingCents:750,openCents:250,memos:[],
   obligations:[{obligation_id:6}],state:{billedCents:250,applications:[app],credits:held}});
  service.usable=async()=>{};
  mockRead('getLastInvoiceMarkersByCustomerID',async()=>({2:{customer_invoice_id:4,created_at:new Date()}}));
  mockRead('getWriteOffsByCustomerID',async(trx,accountId,ids,markers)=>{reads.push({ids,markers});return {2:pendingWriteOffs};});
  mockRead('getPaymentsByCustomerID',async(trx,accountId,ids,markers,options)=>{
   assert.deepEqual(ids,[2]);
   assert.equal(markers[2].customer_invoice_id,4);
   // A replacement issues no unbilled work. Its auto draws stay with the work.
   assert.deepEqual(options,{billingDate:date,allowList:{transactionIds:[],occurrenceIds:[]}});
   return {2:payments};
  });
  mockRead('getRetainersByCustomerID',async()=>({2:retainers}));
  mockRead('getRetainerEventsByCustomerID',async(trx,accountId,ids,markers)=>{
   assert.equal(markers[2].customer_invoice_id,4);
   return {2:events};
  });
  const result=await rebill.preview(db,args);
  if(afterPreview){
   afterPreview();
   await assert.rejects(rebill.commit(db,{...args,body:{...args.body,previewFingerprint:result.previewFingerprint}}),
    err=>err.statusCode===409 && /preview is stale/.test(err.message));
  }
  return {...result,reads:[...reads],detail:rebill.replacementCalculation({scope,spec,targets:[],state:{billedCents:0,credits:held},
   ...await rebill.pendingStatementItems(db,scope,date),correctionSummary:[]})};
 }finally{Object.assign(service,{position,usable});Object.assign(invoices,originals);}
}

describe('void and rebill application funding',()=>{
 it('previews $1 due after cancelling a $5 write-off on $7.50',async()=>{
  const {impact}=await previewWith([]);
  assert.equal(impact.replacementBalance,'1.00');
  assert.equal(impact.pendingWriteOffsApplied,'0.00');
  assert.equal(impact.releasedReceiptCredit,'0.00');
  assert.equal(impact.creditApplied,'0.00');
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

// A job-level write-off entered after the newest statement is pending for the
// next statement. The replacement IS that next statement: finalize locks every
// customer_writeoffs row created before it and the next statement gate starts
// after it, so the replacement must apply the write-off (it used to print and
// issue $0 write-offs while still locking the row, losing the credit).
describe('void and rebill applies pending job write-offs it locks',()=>{
 const jobWriteOff={writeoff_id:21,customer_id:2,customer_invoice_id:null,customer_job_id:8,writeoff_amount:'-0.25',writeoff_reason:'Courtesy'};
 const invoiceLinked={writeoff_id:22,customer_id:2,customer_invoice_id:7,customer_job_id:null,writeoff_amount:'-0.40'};

 it('preview reads the engine write-off gate for this customer and nets only the job-level write-off',async()=>{
  const {impact,reads}=await previewWith([jobWriteOff,invoiceLinked]);
  assert.deepEqual(reads.map(r=>r.ids),[[2]]);
  assert.equal(reads[0].markers[2].customer_invoice_id,4);
  // Invoice-linked write-offs are already receipt-ledger applications.
  assert.equal(impact.pendingWriteOffsApplied,'-0.25');
  assert.equal(impact.replacementBalance,'0.75');
  assert.equal(impact.sourceBalanceAfter,'0.75');
 });

 it('a pending write-off changes the preview fingerprint, so a write-off entered after preview refuses the commit',async()=>{
  const none=await previewWith([]);
  const one=await previewWith([jobWriteOff]);
  const changed=await previewWith([{...jobWriteOff,writeoff_amount:'-0.30'}]);
  assert.notEqual(none.previewFingerprint,one.previewFingerprint);
  assert.notEqual(one.previewFingerprint,changed.previewFingerprint);
  assert.equal((await previewWith([])).previewFingerprint,none.previewFingerprint);
 });

 it('held receipt credit is used only for what remains after the write-off',async()=>{
  const {impact}=await previewWith([jobWriteOff],{held:[{credit_id:1,kind:'held_receipt',availableCents:500,amount:'5.00'}]});
  assert.equal(impact.creditApplied,'0.75');
  assert.equal(impact.replacementBalance,'0.00');
 });

 it('the replacement statement carries the write-off: totals, listed rows, and charges issued net of it',()=>{
  const spec={total:10000,lines:[{description:'Corrected work',amount:'100.00',originalTransactionId:null}]};
  const state={billedCents:5000,credits:[{credit_id:1,kind:'held_receipt',availableCents:2000,amount:'20.00'}]};
  const c=rebill.replacementCalculation({...noCash,scope,state,targets:[],spec,writeOffs:[{...jobWriteOff,writeoff_amount:'-25.00'}],correctionSummary:[]});
  assert.equal(c.writeOffs.writeOffTotal,-25);
  assert.equal(c.writeOffs.writeOffsListedTotal,-25);
  assert.deepEqual(c.writeOffs.writeOffRecords.map(w=>w.writeoff_id),[21]);
  assert.equal(c.preCreditInvoiceTotal,125); // 50 + 100 - 25
  assert.equal(c.heldCreditApplied,20);
  assert.equal(c.invoiceTotal,105);
  // receipt-finalize.append issues transactionsTotal + writeOffTotal as the new obligation.
  assert.equal(Math.round((c.transactions.transactionsTotal+c.writeOffs.writeOffTotal)*100),7500);
  // Lines add up: outstanding + charges + write-offs - receipt credit = Balance Due.
  assert.equal(c.outstandingInvoices.outstandingInvoiceTotal+c.transactions.transactionsTotal+c.writeOffs.writeOffTotal-c.heldCreditApplied,c.invoiceTotal);
 });

 it('without pending write-offs the replacement is unchanged',()=>{
  const spec={total:10000,lines:[{description:'Corrected work',amount:'100.00',originalTransactionId:null}]};
  const c=rebill.replacementCalculation({...noCash,scope,state:{billedCents:5000,credits:[]},targets:[],spec,writeOffs:[],correctionSummary:[]});
  assert.equal(c.writeOffs.writeOffTotal,0);
  assert.deepEqual(c.writeOffs.writeOffRecords,[]);
  assert.equal(c.invoiceTotal,150);
  assert.equal(c.preCreditInvoiceTotal,150);
 });
});

describe('void and rebill applies pending cash once',()=>{
 const payment={customer_id:2,payment_id:31,customer_invoice_id:null,form_of_payment:'Check',payment_amount:'-0.30',payment_date:date};
 const draw={...payment,payment_id:32,form_of_payment:'Retainer',payment_amount:'-0.20',retainer_id:42};
 const retainer={retainer_id:42,current_amount:'-2.00',is_retainer_active:true};
 const event={event_id:50,kind:'refund',direction:'decrease',amount:'0.50',available_after:'2.00',reason:'Return unused funds',event_date:date};

 it('credits and prints the unlinked payment only',async()=>{
  const linked={...payment,payment_id:33,customer_invoice_id:4,form_of_payment:'Receipt application'};
  const {impact,detail}=await previewWith([],{payments:[payment,linked]});
  assert.equal(impact.pendingPaymentsApplied,'-0.30');
  assert.equal(impact.replacementBalance,'0.70');
  assert.deepEqual(detail.payments.paymentRecords,[payment]);
  assert.equal(detail.payments.paymentTotal,-0.30);
  assert.equal(detail.invoiceTotal,0.70);
 });

 it('credits the draw through payments and prints the remaining retainer and its refund',async()=>{
  const {impact,detail}=await previewWith([],{payments:[draw],retainers:[retainer],events:[event]});
  assert.equal(impact.replacementBalance,'0.80');
  assert.equal(detail.invoiceTotal,0.80);
  assert.equal(detail.preRetainerInvoiceTotal,1);
  assert.equal(detail.retainerAppliedToInvoice,-0.20);
  assert.equal(detail.remainingRetainer,-2);
  assert.deepEqual(detail.payments.paymentRecords,[draw]);
  assert.deepEqual(detail.retainers.events,[event]);
  assert.deepEqual(detail.retainers.retainerRecords,[retainer]);
 });

 it('refuses commit when a payment or availability-only event arrives after preview',async()=>{
  const payments=[],events=[];
  await previewWith([],{payments,afterPreview:()=>payments.push(payment)});
  await previewWith([],{events,afterPreview:()=>events.push(event)});
  const before=await previewWith([],{payments:[draw,payment]});
  assert.equal(before.previewFingerprint,(await previewWith([],{payments:[payment,draw]})).previewFingerprint);
 });

 it('carries the same mixed-payment balance into Create Invoice, Account Audit and AR',async()=>{
  const writeoff={writeoff_id:21,customer_id:2,customer_invoice_id:null,writeoff_amount:'-0.25',created_at:date};
  const {detail,impact}=await previewWith([writeoff],{payments:[payment,draw]});
  const {newInvoiceObject,stampPayments}=require('../../../src/endpoints/invoice/invoiceDataInsertions/dataInsertionOrchestrator');
  const {calculateInvoices}=require('../../../src/endpoints/invoice/createInvoice/invoiceCalculations/calculateInvoices');
  const {auditCustomerLedger}=require('../../../src/endpoints/accountAudit/account-audit-logic');
  const {append}=require('../../../src/endpoints/payments/receipt-finalize');
  const {readMany}=require('../../../src/endpoints/payments/receipt-balances');
  const base={account_id:1,billing_entity_id:3,customer_id:2},issuedAt=date+'T12:00:00Z';
  const customer={...base,display_name:'Test client',is_customer_active:true};
  const issued={...newInvoiceObject({...detail,customerContactInformation:{account_id:1,customer_info_id:5},
   invoiceNumber:'INV-5',dueDate:date},{2:'replacement.zip'},8,date),...base,customer_invoice_id:5,created_at:issuedAt};
  const store=buildStubDb({ar_derivations:[{...base,as_of:date,created_at:date}],
   customer_payments:[payment,draw].map(p=>({...base,...p,created_at:date}))});
  // Supply the Postgres column defaults used by receipt-finalize.append.
  const trx=table=>{
   const q=store(table);
   const defaults={ar_obligations:{obligation_id:11},ar_applications:{application_id:12,direction:1}};
   if(defaults[table]){
    const insert=q.insert;
    q.insert=row=>insert({created_at:issuedAt,...defaults[table],...row});
   }
   return q;
  };
  trx.raw=(sql,...bindings)=>sql.includes('AS cutoff')?{rows:[{cutoff:issuedAt}]}:store.raw(sql,...bindings);
  await stampPayments(trx,issued,detail.payments.allPaymentRecords.map(p=>p.payment_id));
  await append(trx,scope,issued,detail,8);
  const stamped=await trx('customer_payments');
  assert.deepEqual(stamped.map(p=>p.customer_invoice_id),[5,5]);
  assert.equal(issued.total_payments,-0.50);
  assert.equal(issued.total_write_offs,-0.25);
  const [next]=calculateInvoices([customer],{customerOutstandingInvoices:{2:[issued]},lastInvoiceDateByCustomerID:{2:date},
   customerTransactions:{},customerPayments:{},customerWriteOffs:{},customerRetainers:{}});
  const {totals}=auditCustomerLedger({customer,invoices:[issued],payments:stamped,writeoffs:[writeoff],transactions:[]});
  const states=await readMany(trx,{...scope,customerIds:[2]});
  assert.equal(impact.replacementBalance,'0.25');
  assert.equal(issued.remaining_balance_on_invoice,0.25);
  assert.equal(next.invoiceTotal,0.25);
  assert.equal(totals.audit_balance,0.25);
  assert.equal(totals.unbilled_payments,0);
  assert.equal(states[2].billedCents,25);
 });

 it('applies a payment, draw and write-off before budgeting held receipt credit',async()=>{
  const writeoff={writeoff_id:21,customer_id:2,customer_invoice_id:null,writeoff_amount:'-0.25'};
  const held=[{credit_id:1,kind:'held_receipt',availableCents:40,amount:'0.40'}];
  const {impact,detail}=await previewWith([writeoff],{payments:[payment,draw],events:[event],held});
  assert.equal(impact.pendingPaymentsApplied,'-0.50');
  assert.equal(impact.pendingWriteOffsApplied,'-0.25');
  assert.equal(impact.creditApplied,'0.25');
  assert.equal(impact.replacementBalance,'0.00');
  assert.equal(detail.preRetainerInvoiceTotal,0.45);
  assert.equal(detail.preCreditInvoiceTotal,0.25);
  assert.equal(detail.heldCreditApplied,0.25);
  assert.equal(detail.invoiceTotal,0);
 });
});
