'use strict';
const {PathScenario,expect,ok}=require('./_path-matrix');
const {randomUUID}=require('crypto');
const {ago}=require('./_scenario');
// D7: the void-and-rebill preview and commit must apply one date rule, and a
// pending payment is never applied before the day it was received.
describe('D7 void-and-rebill dates',function(){
 this.timeout(180000);let s,e;
 const req=(method,path,body,key=randomUUID())=>{let r=s.request[method](path).set('Authorization','Bearer '+s.token('sa')).set('Idempotency-Key',key);return body===undefined?r:r.send(body);};
 const invoice=async(c,amount)=>{const j=c.job || (c.job=await s.job(c));await s.work(c,j,amount,{entityId:e});await s.finalize([c],{entityId:e,allowSameDayRebill:true});return s.db('customer_invoices').where({customer_id:c.id}).whereNull('parent_invoice_id').orderBy('customer_invoice_id','desc').first();};
 const body=(date,amount=120)=>({entityId:e,replacementEntityId:e,reason:'Correct invoice charges',date,lines:[{description:'Corrected professional services',amount}]});
 const preview=(i,b)=>req('post',`/invoices/${i.customer_invoice_id}/void-rebill/preview`,b);
 const commit=(i,b,previewFingerprint)=>req('post',`/invoices/${i.customer_invoice_id}/void-rebill`,{...b,previewFingerprint});
 const day=column=>s.db.raw("to_char(??,'YYYY-MM-DD') AS d",[column]);
 before(async()=>{s=await new PathScenario().boot();e=(await s.db('billing_entities').where({account_id:1,is_default:true}).first()).billing_entity_id;});
 after(async()=>{if(s)await s.close();});

 describe('Part A: preview and commit apply the same date rule',()=>{
  const MESSAGE=/A new statement cannot precede the latest issued statement date\./;
  let c,first,second;
  before(async()=>{
   // Statement 1 at today-40 and Statement 2 at today-10.
   c=await s.customer('D7 two statements');first=await invoice(c,100);await s.shift(30);second=await invoice(c,50);await s.shift(10);
   await s.check(c,{n:150,b:150,r:0});
  });
  it('previews and commits agree on the latest-statement boundary',async()=>{
   const between=body(ago(25));
   const refusedPreview=await s.refused(()=>preview(first,between),409,409,MESSAGE);
   const refusedCommit=await s.refused(()=>commit(first,between,'not-a-real-preview'),409,409,MESSAGE);
   expect(refusedPreview.body.message).to.equal(refusedCommit.body.message);
  });
  it('a date equal to the latest statement date is still allowed, and commits what the preview showed',async()=>{
   const latest=(await s.db('customer_invoices').select(day('invoice_date')).where({customer_invoice_id:second.customer_invoice_id}).first()).d;
   const b=body(latest),p=ok(await preview(first,b));
   const done=ok(await commit(first,b,p.previewFingerprint));
   expect(done.impact).to.deep.equal(p.impact);
   expect((await s.db('customer_invoices').select(day('invoice_date')).where({customer_invoice_id:done.replacement.customer_invoice_id}).first()).d).to.equal(latest);
   await s.check(c,{n:170,b:170,r:0});
  });
 });

 describe('Part B: a payment is not applied before it was received',()=>{
  let c,original,billingDay,paymentDay,pendingId;
  before(async()=>{
   // Statement 1 at today-30, an unlinked pending payment dated today-10, rebill dated today-20.
   c=await s.customer('D7 future pending payment');original=await invoice(c,100);await s.shift(30);
   billingDay=ago(20);paymentDay=ago(10);
   const [row]=await s.db('customer_payments').insert({account_id:1,customer_id:c.id,billing_entity_id:e,created_by_user_id:1,payment_date:paymentDay,payment_amount:-40,form_of_payment:'Check',payment_reference_number:'D7-PENDING',is_transaction_billable:true,customer_invoice_id:null}).returning('payment_id');
   pendingId=row.payment_id ?? row;
  });
  it('applies the pending payment on its own date, not the earlier statement date',async()=>{
   const b=body(billingDay),p=ok(await preview(original,b));
   expect(p.impact.pendingPaymentsApplied).to.equal('-40.00');
   const done=ok(await commit(original,b,p.previewFingerprint));
   const replacementId=done.replacement.customer_invoice_id;
   expect((await s.db('customer_invoices').select(day('invoice_date')).where({customer_invoice_id:replacementId}).first()).d).to.equal(billingDay);
   // The payment stays attached to the replacement statement; its application is dated no earlier than the payment.
   expect((await s.db('customer_payments').where({payment_id:pendingId}).first()).customer_invoice_id).to.equal(replacementId);
   const applications=await s.db('ar_applications').select('amount',day('effective_date')).where({account_id:1,customer_id:c.id,source_kind:'legacy_pending_payment'}).andWhere('source_key','like',`issue-pending/${replacementId}/%`);
   expect(applications,'pending payment application').to.have.length.above(0);
   expect(applications.reduce((n,a)=>n+Math.round(Number(a.amount)*100),0)).to.equal(4000);
   for(const a of applications)expect(a.d,'effective date of a pending payment application').to.equal(paymentDay);
   // Conservation: 120 corrected charge less the 40 payment, and every view agrees.
   await s.check(c,{n:80,b:80,r:0});
  });
 });
});
