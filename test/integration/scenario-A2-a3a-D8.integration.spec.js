'use strict';
const {A2Scenario,expect,ok}=require('./_a2-account');
const {today}=require('./_scenario');
// Audit A2 a3a-D8 (tenant 9001), the guidance sub-claim. Held credit from a check flagged as bounced blocks deactivating its business
// (entities-service.js heldClientCredit counts every held lot, flagged or not; the block itself is intended: an inactive business
// cannot transfer or receive credit). But heldCreditMessage (entities-service.js:70) tells the admin to "transfer held receipt
// credit ... or refund it", while credits-router.js:29 and corrections-service.js:137 refuse both actions for flagged credit with
// "Resolve the bounced-check exception ...". The instructions for clearing the block are therefore impossible to follow.
// The other two sub-claims are not defects:
// - "reversed transfers listed as active": a receipt reversal does NOT delete a transfer. receipts-service.js:214-216 appends a
//   compensating kind='reversal' event (direction +1, reversal_of the transfer debit) and :218 cancels each destination lot, so the
//   original kind='transfer' event stays. GET /credits/transfers (credits-router.js:18) lists kind='transfer' events and
//   docs/ledger/receipts-and-obligations.md:33 documents it as "Read-only receipt-credit transfer history". The response
//   (credits-router.js:18 select list) carries no active/status field, so it does not present the entry as an active transfer;
//   a reversed transfer remaining in a history list is the documented design.
// - the customers join (credits-router.js:18): every row is filtered by ev.account_id and ev.customer_id is a foreign key, so it
//   cannot cross tenants.
// The prefix of the second business must be letters only (entities-service.js:11 /^[A-Z]{1,12}$/), hence 'AXF'.
describe('A2 a3a-D8 deactivation guidance for a business holding flagged check credit',function(){
 this.timeout(180000);let s;
 before(async()=>{s=await new A2Scenario().boot();});
 after(async()=>{if(s)await s.close();});
 it('a3a-D8: the deactivation refusal tells the admin to resolve the bounced check first, not to transfer or refund flagged credit',async()=>{
  const biz=await s.business('AXF');
  const c=await s.customer('A2 D8 flagged credit');await s.invoice(c,1150,biz);
  const receipt=await s.receive(c,1500,{applied:1150,entityId:biz,reference:'A2-D8-CHECK'});
  expect(receipt.remainingCredit,'precondition: $350.00 held credit').to.equal('350.00');
  const path=`/payments/receipts/${receipt.receipt.receipt_id}`;
  ok(await s.idem('post',path+'/exceptions',{condition:'bounced_check',reason:'Returned check',ledgerFingerprint:ok(await s.idem('get',path)).ledgerFingerprint}));
  const state=await s.openState(c,biz);
  const lot=state.credits.find(l=>l.kind==='held_receipt');
  expect(lot.receiptBlocked,'precondition: the held credit is flagged (blocked)').to.equal(true);
  expect(lot.availableCents,'precondition: $350.00 available').to.equal(35000);

  // Precondition 1: refunding the flagged credit is refused.
  const refundable=ok(await s.idem('get',`/credits/${lot.credit_id}/refundable`));
  await s.refused(()=>s.idem('post',`/credits/${lot.credit_id}/refunds`,{entityId:biz,amount:350,date:today(),method:'cash',reason:'Return flagged credit',ledgerFingerprint:refundable.ledgerFingerprint}),409,409,/bounced-check exception/i);
  // Precondition 2: transferring the flagged credit to the default business is refused.
  const listed=ok(await s.idem('get',`/credits?customerId=${c.id}&entityId=${biz}`));
  await s.refused(()=>s.idem('post','/credits/transfers',{customerId:c.id,sourceEntityId:biz,destinationEntityId:s.entity,creditId:lot.credit_id,amount:350,reason:'Move flagged credit',ledgerFingerprint:listed.ledgerFingerprint}),409,409,/bounced-check exception/i);

  // The business cannot be deactivated while it holds the credit (intended) ...
  const row=await s.db('billing_entities').where({billing_entity_id:biz}).first();
  const res=await s.refused(()=>s.idem('patch',`/billing-entities/${biz}`,{active:false,expectedVersion:row.version??1,reason:'A2 deactivate'}),409,409,/\$350\.00 of client credit/);
  // ... and the instructions must be possible to follow: resolve the bounced check first.
  const message=String(res.body.message);
  expect(message,'the guidance names the bounced check').to.match(/bounced/i);
  expect(message,'the guidance says to resolve the exception first').to.match(/resolve/i);
 });
});
