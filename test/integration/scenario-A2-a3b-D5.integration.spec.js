'use strict';
const {A2Scenario,expect,ok}=require('./_a2-account');
const {day}=require('../../src/endpoints/payments/receipt-values');
const {today,money}=require('./_scenario');
// Audit A2 a3b-D5 (tenant 9001). AR "last payment" (accounts-receivable-service.js last_payment CTE) is the newest
// customer_payments row of any sign.
// (a) A bounced check leaves a positive Reversal row dated the bounce day, so the client shows a last payment of the bounced
//     amount and no "work since last payment".
// (b) A $1,000.00 receipt split over four invoices is stored as four $250.00 application rows, so the last payment shows $250.00.
// (c) A $300.00 receipt held entirely as credit creates no customer_payments row at all (no application), and the client has no
//     billed debt, so legacy aging omits the client and obligation-aging.js:33 substitutes {} for its metadata: the fields are
//     missing instead of showing the receipt.
// Expected: the bounced check is no payment (null, work since = true); the split receipt is one $1,000.00 payment; the held
// receipt is the last payment (today, $300.00) with no work since it.
describe('A2 a3b-D5 AR last-payment fields',function(){
 this.timeout(180000);let s;
 const lastPayment=row=>({last_payment_date:row.last_payment_date==null?null:day(row.last_payment_date),last_payment_amount:row.last_payment_amount??null,has_work_since_last_payment:row.has_work_since_last_payment??null});
 before(async()=>{s=await new A2Scenario().boot();});
 after(async()=>{if(s)await s.close();});
 it('a3b-D5: a bounced check is not the last payment, a split $1,000.00 receipt is one payment and a fully held $300.00 receipt is shown',async()=>{
  // (a) $500 check on a $500 statement, then flagged and reversed as a bounced check.
  const bounced=await s.customer('A2 D5 bounced check');await s.invoice(bounced,500);
  const first=await s.receive(bounced,500,{reference:'A2-D5-BOUNCE'});
  const path=`/payments/receipts/${first.receipt.receipt_id}`;
  ok(await s.idem('post',path+'/exceptions',{condition:'bounced_check',reason:'Returned check',ledgerFingerprint:ok(await s.idem('get',path)).ledgerFingerprint}));
  ok(await s.idem('post',path+'/reversals',{reason:'Returned check',ledgerFingerprint:ok(await s.idem('get',path)).ledgerFingerprint}));
  expect((await s.openState(bounced)).billedCents,'precondition: the bounce restored the $500 debt').to.equal(50000);
  const a=await s.aging(bounced);
  expect(a,'precondition: the bounced client is listed').to.exist;
  expect(money(a.total_outstanding),'precondition: AR shows the restored debt').to.equal(500);

  // (b) four $300.00 invoices, one $1,000.00 receipt applied $250.00 to each.
  const split=await s.customer('A2 D5 split receipt');
  for(let i=0;i<4;i++)await s.invoice(split,300);
  const st=await s.openState(split);
  expect(st.obligations,'precondition: four open invoices').to.have.length(4);
  await s.receive(split,1000,{reference:'A2-D5-SPLIT',reason:'Spread evenly',allocations:st.obligations.map(o=>({obligationId:o.obligation_id,amount:250}))});
  const applications=await s.db('customer_payments').where({customer_id:split.id,form_of_payment:'Receipt application'});
  expect(applications.map(p=>money(p.payment_amount)),'precondition: four $250.00 application rows').to.deep.equal([-250,-250,-250,-250]);
  const b=await s.aging(split);
  expect(money(b.total_outstanding),'precondition: $200.00 still owed').to.equal(200);

  // (c) a $300.00 receipt with no allocation: the whole amount is held credit, there is no billed debt and no application.
  const held=await s.customer('A2 D5 unallocated receipt');
  const heldReceipt=await s.receive(held,300,{applied:0,reference:'A2-D5-HELD'});
  expect(heldReceipt.applied,'precondition: nothing applied').to.equal('0.00');
  expect(heldReceipt.remainingCredit,'precondition: $300.00 held').to.equal('300.00');
  const heldState=await s.openState(held);
  expect(heldState.billedCents,'precondition: zero billed debt').to.equal(0);
  expect(heldState.credits.filter(l=>l.kind==='held_receipt').reduce((n,l)=>n+l.availableCents,0),'precondition: $300.00 held credit').to.equal(30000);
  expect(await s.db('ar_applications').where({customer_id:held.id}),'precondition: no application').to.have.length(0);
  expect(await s.db('customer_payments').where({customer_id:held.id}),'precondition: no application payment row').to.have.length(0);
  expect(await s.db('payment_receipts').where({customer_id:held.id}).select('amount','receipt_date').then(r=>r.map(x=>({amount:money(x.amount),date:day(x.receipt_date)}))),'precondition: one $300.00 receipt dated today').to.deep.equal([{amount:300,date:today()}]);
  const c=await s.aging(held);
  expect(c,'the held-credit client is listed in AR').to.exist;
  expect(money(c.unapplied_credit),'precondition: AR shows the $300.00 held credit').to.equal(300);
  expect(money(c.total_outstanding),'precondition: AR shows zero billed debt').to.equal(0);

  const observed={bounced:lastPayment(a),split:{last_payment_amount:b.last_payment_amount},held:lastPayment(c)};
  expect(observed).to.deep.equal({
   bounced:{last_payment_date:null,last_payment_amount:null,has_work_since_last_payment:true},
   split:{last_payment_amount:1000},
   held:{last_payment_date:today(),last_payment_amount:300,has_work_since_last_payment:false}
  });
 });
});
