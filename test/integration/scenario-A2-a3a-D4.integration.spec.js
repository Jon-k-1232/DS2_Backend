'use strict';
const {A2Scenario,expect,ok}=require('./_a2-account');
const {today}=require('./_scenario');
// Audit A2 a3a-D4 (tenant 9001). A cancelled $5,000.00 receipt stays in payment_receipts (append-only). Two independent readers list
// receipts as "cash received": the next statement's receipt summary (statementExtras.js, templateOnePayments.js) and the customer
// statement (receivables-report.js:10, printed at customer-statement.js:176 as "Cash received (each receipt once ...)").
// Both must present only the real $50.00.
describe('A2 a3a-D4 cancelled receipt in the cash-received presentations',function(){
 this.timeout(180000);let s;
 before(async()=>{s=await new A2Scenario().boot();});
 after(async()=>{if(s)await s.close();});
 it('a3a-D4: a cancelled $5,000.00 receipt is not part of the cash received once the real $50.00 is entered',async()=>{
  const c=await s.customer('A2 D4 cancelled receipt');await s.invoice(c,100);
  const wrong=await s.receive(c,5000,{applied:100,reference:'A2-D4-ENTRY-ERROR'});
  const detail=ok(await s.idem('get',`/payments/receipts/${wrong.receipt.receipt_id}`));
  ok(await s.idem('post',`/payments/receipts/${wrong.receipt.receipt_id}/cancellations`,{reason:'Entered the wrong amount',ledgerFingerprint:detail.ledgerFingerprint}));
  const real=await s.receive(c,50,{applied:50,reference:'A2-D4-REAL'});
  const wrongId=wrong.receipt.receipt_id,realId=real.receipt.receipt_id;
  // Preconditions: the mistaken receipt is reversed, only the real $50.00 is outstanding cash, debt is 100 - 50.
  expect(await s.db('receipt_events').where({receipt_id:wrongId,kind:'reversed'}),'the $5,000 receipt was cancelled').to.have.length(1);
  expect((await s.openState(c)).billedCents,'billed balance after the real receipt').to.equal(5000);
  expect(await s.db('payment_receipts').where({customer_id:c.id}).orderBy('receipt_id').pluck('receipt_id'),'both receipts remain stored (append-only)').to.deep.equal([wrongId,realId]);

  // Presentation 1: the receipt summary of the next statement.
  const summary=(await s.preview(c)).receiptSummary;
  expect(summary.map(r=>r.receipt_id),'receipts the next statement would list as cash received').to.include(realId);
  expect(summary.map(r=>r.receipt_id),'preview: a cancelled receipt is not cash received').not.to.include(wrongId);
  expect(summary.reduce((n,r)=>n+Number(r.amount),0),'preview: Cash received total').to.equal(50);

  // Presentation 2: the printed customer statement (PDF text, each receipt once).
  const text=s.pdf(await s.binary(`/customer/statement/${s.base}/${c.id}?end=${today()}`));
  const start=text.indexOf('Cash received (each receipt once');
  expect(start,'precondition: the statement has a Cash received section').to.be.at.least(0);
  const section=text.slice(start);
  const line=id=>new RegExp(`Receipt #${id}(?!\\d)[^$]*\\$([\\d,]+\\.\\d{2})`);
  const printed=section.match(line(realId));
  expect(printed,`precondition: the real receipt is printed in: ${section.slice(0,400)}`).to.exist;
  expect(printed[1],'statement: the real receipt prints $50.00').to.equal('50.00');
  expect(section,'statement: a cancelled receipt is not presented as cash received').not.to.match(new RegExp(`Receipt #${wrongId}(?!\\d)`));
  expect(section,'statement: the cancelled $5,000.00 amount is not presented').not.to.include('5,000.00');
 });
});
