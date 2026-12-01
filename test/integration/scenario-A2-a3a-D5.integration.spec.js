'use strict';
const {A2Scenario,expect,ok}=require('./_a2-account');
// Audit A2 a3a-D5 (tenant 9001). The receipt route accepts a reference up to 100 characters (receipts-service.js text(...,100)),
// but the compatibility payment row stores it in customer_payments.payment_reference_number varchar(50).
// A 51-100 character reference must be refused with 400 (or accepted); it must never surface as HTTP 500.
describe('A2 a3a-D5 payment reference longer than the payment column',function(){
 this.timeout(180000);let s;
 before(async()=>{s=await new A2Scenario().boot();});
 after(async()=>{if(s)await s.close();});
 it('a3a-D5: a 60-character payment reference is refused with 400 (or accepted), never HTTP 500',async()=>{
  const c=await s.customer('A2 D5 long reference');await s.invoice(c,200);
  // Precondition: a 50-character reference (the column limit) is accepted.
  ok(await s.receive(c,40,{reference:'A'.repeat(50),raw:true}));
  const long='B'.repeat(60);
  const res=await s.receive(c,40,{reference:long,raw:true});
  expect([200,400],`60-character reference: HTTP ${res.status} ${JSON.stringify(res.body)}`).to.include(res.status);
  if(res.status===400)expect(await s.db('payment_receipts').where({customer_id:c.id,reference:long}),'a refused receipt saves nothing').to.have.length(0);
  else expect(await s.db('payment_receipts').where({customer_id:c.id,reference:long}),'an accepted receipt is stored with its full reference').to.have.length(1);
 });
});
