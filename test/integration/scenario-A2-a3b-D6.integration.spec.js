'use strict';
const {A2Scenario,expect,ok}=require('./_a2-account');
const {money}=require('./_scenario');
const receivables=require('../../src/endpoints/payments/receivables-report');
// Audit A2 a3b-D6 (tenant 9001). $1,500.00 check on $1,150.00 owed leaves $350.00 held credit. While the check is flagged as
// bounced that credit is blocked: the statement engine reports heldCreditAvailable 0 (receipt-exceptions.js availableHeldCents)
// but AR unapplied_credit (obligation-aging.js:31) and the receivables report (receivables-report.js:13, used by the customer
// statement and Account Audit) still add up every held lot, blocked or not.
// Three independent reads of the same flagged check are asserted: the engine, the receivables report's business section, and AR's
// unapplied_credit (read from the row, with an absent row NOT counted as proof). Row visibility is a separate assertion.
// POLICY-SENSITIVE (owner decision recorded here): the spendable credit of a flagged check is exactly $0.00 everywhere, and a client
// with zero billed debt and only blocked credit is not a live AR row (obligation-aging.js:32 keeps a zero-debt row only for
// spendable held credit; docs/invoicing/accounts-receivable.md:25 treats held credit as separate from billed debt). Reverse either
// half and this test must be rewritten, not "fixed".
describe('A2 a3b-D6 AR unapplied credit of a flagged check',function(){
 this.timeout(180000);let s;
 const report=async c=>{
  const out=await s.appDb.transaction(trx=>receivables.read(trx,s.account,c.id));
  const section=out.sections.find(x=>x.billing_entity_id===s.entity);
  expect(section,'the receivables report has the default business section').to.exist;
  return {business:money(section.held_receipt_credit),total:money(out.held_receipt_credit)};
 };
 before(async()=>{s=await new A2Scenario().boot();});
 after(async()=>{if(s)await s.close();});
 it('a3b-D6: a flagged check leaves exactly $0.00 spendable credit in the engine, the receivables report and AR, and the zero-debt client leaves live AR',async()=>{
  const c=await s.customer('A2 D6 flagged check');await s.invoice(c,1150);
  const r=await s.receive(c,1500,{applied:1150,reference:'A2-D6-CHECK'});
  expect(r.remainingCredit,'precondition: $350.00 held').to.equal('350.00');
  const row0=await s.aging(c);
  expect(row0,'precondition: before the flag the client is listed').to.exist;
  expect({engine:money((await s.preview(c)).heldCreditAvailable),ar:money(row0.unapplied_credit),billed:money(row0.total_outstanding),report:await report(c)},
   'precondition: before the flag every view shows the $350.00 and no billed debt').to.deep.equal({engine:350,ar:350,billed:0,report:{business:350,total:350}});
  const path=`/payments/receipts/${r.receipt.receipt_id}`;
  ok(await s.idem('post',path+'/exceptions',{condition:'bounced_check',reason:'Returned check',ledgerFingerprint:ok(await s.idem('get',path)).ledgerFingerprint}));
  const flagged=(await s.openState(c)).credits.find(l=>l.kind==='held_receipt');
  expect(flagged.receiptBlocked,'precondition: the lot is blocked').to.equal(true);
  expect((await s.openState(c)).billedCents,'precondition: still no billed debt').to.equal(0);
  const engine=money((await s.preview(c)).heldCreditAvailable);
  const reported=await report(c),zeroDebt=await s.aging(c);

  // Keep the very same flagged lot, but give this client a reason to remain in AR.
  await s.invoice(c,100);
  const state=await s.openState(c);
  const retained=state.credits.find(l=>l.credit_id===flagged.credit_id);
  expect(retained).to.include({availableCents:35000,receiptBlocked:true});
  expect(state.billedCents,'new unpaid charge').to.equal(10000);
  const debtor=await s.aging(c);
  expect(debtor,'AR must still list the unpaid $100').to.exist;
  expect(debtor.total_outstanding).to.equal(100);
  expect({engine,reported,zeroDebtListed:!!zeroDebt,unapplied:debtor.unapplied_credit}).to.deep.equal({
   engine:0,reported:{business:0,total:0},zeroDebtListed:false,unapplied:0
  });
 });
});
