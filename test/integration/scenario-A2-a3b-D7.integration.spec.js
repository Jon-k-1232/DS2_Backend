'use strict';
const {A2Scenario,expect,ok}=require('./_a2-account');
const {today,money}=require('./_scenario');
// Audit A2 a3b-D7 (tenant 9001). A payment P1 of $200.00 entered before the client was converted is applied to INV-1 at its
// issuance ("issue-pending" application, no compatibility payment id). When P1 later bounces, the reversal finds no
// application tied to P1 and reopens the debt as unresolved unknown-age (compatibility-subledger.js
// reopenLegacyPayment). Expected: the restored $200.00 keeps INV-1's age, so 0-30 shows $500.00, unknown age $0.00.
describe('A2 a3b-D7 bounce of a pending payment stamped onto a new statement',function(){
 this.timeout(180000);let s,e;
 before(async()=>{s=await new A2Scenario().boot();e=s.entity;});
 after(async()=>{if(s)await s.close();});
 it('a3b-D7: a $200.00 pending payment that bounces after INV-1 restores the debt into the 0-30 bucket, not unknown age',async()=>{
  const c=await s.customer('A2 D7 pending then bounce'),job=await s.job(c);
  const [row]=await s.db('customer_payments').insert({account_id:s.account,customer_id:c.id,billing_entity_id:e,created_by_user_id:s.admin,payment_date:today(),payment_amount:-200,form_of_payment:'Check',payment_reference_number:'A2-D7-P1',is_transaction_billable:true,customer_invoice_id:null}).returning('payment_id');
  const p1=row.payment_id ?? row;
  await s.work(c,job,500,{entityId:e});
  const issued=(await s.finalize([c],{entityId:e,allowSameDayRebill:true})).committedInvoices[0].customer_invoice_id;
  // Preconditions: the pending payment was stamped onto INV-1 and AR shows the $300.00 net in 0-30.
  expect((await s.db('customer_payments').where({payment_id:p1}).first()).customer_invoice_id,'P1 stamped onto a statement').not.to.equal(null);
  const before=await s.aging(c);
  expect({total:money(before.total_outstanding),b0_30:money(before.bucket_0_30),unknown:money(before.bucket_unknown)}).to.deep.equal({total:300,b0_30:300,unknown:0});
  // The check bounces: flag the sent statement's payment, then reverse it.
  const exception=ok(await s.post(`/invoices/${issued}/exceptions/${s.base}`,{condition:'bounced_check',reason:'A2 returned check',paymentIds:[p1]}));
  ok(await s.post(`/invoices/${issued}/exceptions/${exception.exception_id}/reverse/${s.base}`));
  const open=await s.openState(c);
  const after=await s.aging(c);
  expect({billed:open.billedCents/100,total:money(after.total_outstanding),b0_30:money(after.bucket_0_30),unknown:money(after.bucket_unknown)}).to.deep.equal({billed:500,total:500,b0_30:500,unknown:0});
 });
});
