'use strict';
const ledger=require('./receipt-ledger'),v=require('./receipt-values');
const {ruleError}=require('./ledger-helpers');
// One date rule for every new statement: finalize, void-and-rebill commit, and the rebill preview.
async function assertBillingDate(trx,scope,billingDate){
 const latest=await trx('invoice_issues as u').join('customer_invoices as i','i.customer_invoice_id','u.invoice_id')
 .where({'u.account_id':scope.accountId,'u.customer_id':scope.customerId,'u.billing_entity_id':scope.entityId}).max({date:'i.invoice_date'}).first();
 if(latest?.date && billingDate<v.day(latest.date))throw ruleError('A new statement cannot precede the latest issued statement date.',409);
}
async function prepare(trx,scope,billingDate){
 await assertBillingDate(trx,scope,billingDate);
 await require('./legacy-obligations').ensure(trx,scope);
}
// This distinguishes payment-specific allocations from older issues that pooled their applications.
const pendingCreditLabel='Surplus from individually applied pending payments';
async function applyPendingPayments(trx,scope,parent,payments,obligations,date,actorId){
 const base=ledger.base(scope),invoiceId=parent.customer_invoice_id;
 const pending=payments.filter(p=>p.customer_invoice_id==null).map(payment=>{
  const received=v.day(payment.payment_date);
  return {payment,appliedOn:received>date?received:date};
 }).sort((a,b)=>a.appliedOn.localeCompare(b.appliedOn) || a.payment.payment_id-b.payment.payment_id);
 let surplus=0,surplusDate;
 for(const {payment,appliedOn} of pending){
  if(appliedOn>v.today())throw ruleError(`Client #${scope.customerId}'s pending payment #${payment.payment_id} would take effect on ${appliedOn}. Reconcile the future date before retrying. No statements in this batch were finalized.`,409);
  const signed=v.cents(payment.payment_amount,{signed:true,zero:true});
  if(signed>0){
   // A legacy positive adjustment lacks reliable application lineage.
   const [debt]=await trx('ar_obligations').insert({...base,original_invoice_id:invoiceId,
    source_key:`issue-pending-reversal/${invoiceId}/${payment.payment_id}`,amount:v.dollars(signed),
    obligation_date:null,effective_date:appliedOn,source_kind:'legacy_unresolved',
    derivation_label:'Legacy pending reversal; original obligation age unresolved'}).returning('*');
   obligations.push({...debt,openCents:signed});
   continue;
  }
  let left=-signed;
  for(const obligation of obligations){
   if(!left)break;
   const amount=Math.min(left,obligation.openCents);
   if(amount<=0 || v.day(obligation.effective_date)>appliedOn)continue;
   await ledger.application(trx,scope,{obligation,amountCents:amount,date:appliedOn,actorId,
    reason:'Apply pending legacy payment at issuance',sourceKind:'legacy_pending_payment',
    sourceKey:`issue-pending/${invoiceId}/${payment.payment_id}/${obligation.obligation_id}`,
    issuedPosting:{payment,carrier:invoiceId},compatibility:false});
   left-=amount;
   obligation.openCents-=amount;
  }
  if(left){
   if(surplus && surplusDate!==appliedOn)throw ruleError(`Client #${scope.customerId} has pending payments on different effective dates that would fund the same surplus credit. Reconcile the excess payments before retrying. No statements in this batch were finalized.`,409);
   surplus+=left;
   surplusDate=appliedOn;
  }
 }
 // Existing statements and funding reports identify one surplus lot per issue.
 if(surplus)await trx('client_credit_lots').insert({...base,amount:v.dollars(surplus),kind:'statement_credit',
  source_key:`issue-pending-credit/${invoiceId}`,original_invoice_id:invoiceId,derivation_label:pendingCreditLabel,effective_date:surplusDate});
}
async function append(trx,scope,parent,detail,actorId){
 const date=v.day(parent.invoice_date),base=ledger.base(scope);
 const old=await ledger.read(trx,scope);
 const grossCents=(detail.transactions.allTransactionRecords || []).filter(r=>r.is_transaction_billable).reduce((n,r)=>n+Math.round(Number(r.total_transaction)*100),0);
 const newCents=Math.round((Number(detail.transactions.transactionsTotal)+Number(detail.writeOffs.writeOffTotal))*100);
 if(newCents>0)await trx('ar_obligations').insert({...base,original_invoice_id:parent.customer_invoice_id,source_key:`issue/${parent.customer_invoice_id}`,amount:v.dollars(newCents),gross_charges:v.dollars(grossCents),price_adjustments:v.dollars(newCents-grossCents),obligation_date:date,due_date:v.day(parent.due_date),effective_date:date,source_kind:'issued_charges'});
 if(newCents<0)await trx('client_credit_lots').insert({...base,amount:v.dollars(-newCents),kind:'statement_credit',original_invoice_id:parent.customer_invoice_id,source_key:`issue-credit/${parent.customer_invoice_id}`,effective_date:date});
 let state=await ledger.read(trx,scope);
 await applyPendingPayments(trx,scope,parent,detail.payments.paymentRecords || [],state.obligations,date,actorId);
 state=await ledger.read(trx,scope);
 const creditBudget=Math.round(Number(detail.heldCreditApplied || 0)*100);
 let heldLeft=creditBudget;
 // Issued credit already lowered B. Applying it only aligns obligations with
 // that signed balance. Held receipt use lowers the new statement exactly once.
 for(const lot of state.credits){
  if(lot.kind==='held_receipt' && lot.receiptBlocked)continue;
  let available=lot.availableCents;
  if(lot.kind==='held_receipt')available=Math.min(available,heldLeft);
  for(const o of state.obligations){const amount=Math.min(available,o.openCents);if(amount<=0)continue;
   const useDate=[date,v.day(lot.effective_date),v.day(o.effective_date)].sort().pop();
   await ledger.consumeCredit(trx,scope,lot,o,amount,{date:useDate,actorId,reason:'Automatic credit use at statement finalization',compatibility:false,issuedParent:parent});
   available-=amount;o.openCents-=amount;if(lot.kind==='held_receipt')heldLeft-=amount;
  }
 }
 if(heldLeft)throw ruleError('Available credit changed. Refresh the statement before finalizing.',409);
 state=await ledger.read(trx,scope);
 // Carry paid obligations too: a later bounced check must restore debt on the
 // current statement rather than reopening an older same-day parent.
 for(const o of state.obligations)await trx('ar_obligation_carriers').insert({...base,obligation_id:o.obligation_id,invoice_id:parent.customer_invoice_id,effective_date:date});
 const expected=Math.round(Number(parent.remaining_balance_on_invoice)*100);
 if(state.billedCents!==expected)throw ruleError(`Obligation reconciliation differs by ${v.dollars(state.billedCents-expected)}. Nothing was finalized.`,409);
 return {beforeBilled:v.dollars(old.billedCents),afterBilled:v.dollars(state.billedCents),heldCreditApplied:v.dollars(creditBudget)};
}
module.exports={prepare,append,assertBillingDate,pendingCreditLabel};
