'use strict';
const {A2Scenario,expect,ok}=require('./_a2-account');
const {today}=require('./_scenario');
// Audit A2 a3a-D1 (tenant 9001). INV1 $100 paid, INV2 $50 open, $30 credit memo on INV1: the client owes $20 net.
// docs/ledger/invoice-corrections.md and docs/invoicing/accounts-receivable.md:36 say a refund of issued statement credit moves
// negative billed balance toward zero. Here the billed balance is +20 (the client OWES), so a $30 cash payout would push it to +50:
// we would pay out and the client would owe more. corrections-service.js:136-143 only checks the lot's availableCents (the $30),
// never the client's billed balance, and posts the refund as +amount (line 143).
// The test does not prescribe HOW the payout is prevented (refundable amount capped at zero, or a refusal with any message).
// It requires only: the attempted $30 payout is refused with a business-rule status (400/409, not 404 or a storage 500, and not a
// stale-fingerprint conflict, because the fingerprint comes from the refund form's own preview), and every table is unchanged.
//
// Sub-claim "a $50 check goes wholly to INV2 (snapshot -$30, no held_receipt), the $30 cannot be transferred and can be refunded
// while the check is flagged bounced" is NOT a separate defect, with sources:
// - no held_receipt lot exists when the $50 check is fully allocated (receipts-service.js:116 creates one only when amount>applied);
// - the $30 cannot be transferred by design: credits-router.js:27 "already on an issued statement ... Use an invoice correction";
// - blocking on a bounced check is per origin receipt (receipt-ledger.js:19 receiptBlocked=blocked.has(l.origin_receipt_id), and
//   receipt-exceptions.js:21 counts only held_receipt lots). The memo lot (corrections-service.js:96) has no origin receipt, so it is
//   not the check's money and is rightly not blocked. With the check applied the billed balance is -$30, and refunding it moves the
//   balance toward zero, which the refund rule allows. If the check later bounces, the reversal restores INV2's $50 and the $20
//   debt is the ordinary bounced-check consequence, not a refund defect.
describe('A2 a3a-D1 refund of memo credit while the client still owes',function(){
 this.timeout(180000);let s,e;
 const memo=async(i,amount)=>{const p=ok(await s.idem('get',`/invoices/${i.customer_invoice_id}/corrections`));return ok(await s.idem('post',`/invoices/${i.customer_invoice_id}/credit-memos`,{entityId:e,amount,reason:'Correct original charge',date:today(),allowCreditExcess:true,ledgerFingerprint:p.ledgerFingerprint}));};
 before(async()=>{s=await new A2Scenario().boot();e=s.entity;});
 after(async()=>{if(s)await s.close();});
 it('a3a-D1: a credit memo on a paid invoice does not allow a cash refund while the client still owes',async()=>{
  const c=await s.customer('A2 D1 memo refund'),inv1=await s.invoice(c,100);
  await s.receive(c,100);await s.invoice(c,50);await memo(inv1,30);
  const st=await s.openState(c);
  // Preconditions (from open obligations): $50 open, a $30 issued statement credit lot from the memo, net owed $20.
  expect(st.obligations.reduce((n,o)=>n+o.openCents,0),'open obligations').to.equal(5000);
  const lot=st.credits.find(l=>l.kind==='statement_credit');
  expect(lot,'memo credit lot').to.exist;expect(lot.availableCents,'memo credit available').to.equal(3000);
  expect(lot.receiptBlocked,'the memo credit is not blocked by a bounced check').to.not.equal(true);
  expect(st.billedCents,'client owes $20 net').to.equal(2000);
  expect(await s.db('client_refunds').where({customer_id:c.id}),'precondition: no refund recorded yet').to.have.length(0);
  // The refund form's own fingerprint, so a stale-ledger conflict cannot stand in for the business rule.
  const preview=ok(await s.idem('get',`/credits/${lot.credit_id}/refundable`));
  expect(preview.ledgerFingerprint,'the refund preview supplies a fingerprint').to.be.a('string');
  const body={entityId:e,amount:30,date:today(),method:'cash',reason:'Return memo credit while client owes',ledgerFingerprint:preview.ledgerFingerprint};
  const before=await s.allState();
  const res=await s.idem('post',`/credits/${lot.credit_id}/refunds`,body);
  expect([400,409],`the $30 payout must be refused, got ${res.status}: ${JSON.stringify(res.body)}`).to.include(res.status);
  expect(res.body.status,`body status matches the refusal: ${JSON.stringify(res.body)}`).to.equal(res.status);
  expect(res.body.code,'not a stale-ledger conflict').to.not.equal('STALE_LEDGER');
  expect(await s.allState(),'a refused payout leaves every committed table unchanged').to.deep.equal(before);
  expect(await s.db('client_refunds').where({customer_id:c.id}),'no refund was recorded').to.have.length(0);
  const after=await s.openState(c);
  expect(after.billedCents,'the balance is still $20 owed').to.equal(2000);
  expect(after.credits.find(l=>l.credit_id===lot.credit_id).availableCents,'the $30 credit is untouched').to.equal(3000);
 });
});
