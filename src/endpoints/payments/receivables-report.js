'use strict';
const ctx=require('../billingEntities/entity-context'),balances=require('./receipt-balances'),v=require('./receipt-values');
const {buckets}=require('../accountsReceivable/obligation-aging');
const {availableHeldCents}=require('./receipt-exceptions');
// Read-only report data. Receipt cash and allocated reductions remain separate.
// a2b-D2: the reporting reader (as AR aging), not the command reader: it never refuses a
// client whose ledger is inconsistent; it reports the balance with the flag.
async function read(db,accountId,customerId,options={}){
 const cutoff=await v.databaseCutoffs(db,options),selected=ctx.current();
 const entities=(await ctx.entities(db,accountId)).filter(e=>!selected || e.billing_entity_id===selected),sections=[];
 for(const e of entities)await ctx.run(e.billing_entity_id,async()=>{
  const state=(await balances.readMany(db,{accountId:Number(accountId),entityId:e.billing_entity_id,customerIds:[Number(customerId)]},cutoff))[Number(customerId)];
  // Cash received lists each receipt that still stands. A cancelled or reversed (bounced) receipt is not cash received once that
  // was effective and recorded; at an earlier cutoff it was still a receipt. A receipt derived from a legacy payment has no receipt
  // event when its check bounces through the payment exception path: the bounce is a positive reversal row in customer_payments
  // (the same rule accounts-receivable-service uses for last payment). It counts once that row is effective and recorded.
  const {rows:receipts}=await db.raw(`
   SELECT r.* FROM payment_receipts r
   WHERE r.account_id=:accountId AND r.customer_id=:customerId AND r.billing_entity_id=:entityId
     AND r.receipt_date<=:asOf AND r.created_at<=:recordedThrough
     ${options.start?'AND r.receipt_date>=:start':''}
     AND NOT EXISTS (
       SELECT 1 FROM receipt_events ev WHERE ev.account_id=r.account_id AND ev.receipt_id=r.receipt_id
         AND ev.kind='reversed' AND ev.effective_date<=:asOf AND ev.created_at<=:recordedThrough
     )
     AND NOT (r.source_kind='legacy_derived' AND EXISTS (
       SELECT 1 FROM customer_payments x WHERE x.account_id=r.account_id AND x.customer_id=r.customer_id
         AND x.payment_amount>0 AND x.note LIKE '[reversal of payment #' || split_part(r.source_key,'/',2) || ']%'
         AND x.payment_date<=:asOf AND x.created_at::timestamptz<=CAST(:recordedThrough AS timestamptz)
     ))
   ORDER BY r.receipt_date,r.receipt_id
  `,{accountId,customerId,entityId:e.billing_entity_id,...cutoff,start:options.start});
  // Spendable credit only: a lot held for a check flagged as bounced is blocked (same rule as the statement engine and AR).
  const held=availableHeldCents(state.credits)/100;
  const issued=state.legacy?state.legacy.statementCreditCents/100:state.credits.filter(c=>c.kind==='statement_credit').reduce((n,c)=>n+c.availableCents,0)/100;
  sections.push({billing_entity_id:e.billing_entity_id,business:e.name,...cutoff,billed_balance:state.billedCents/100,held_receipt_credit:held,issued_statement_credit:issued,aging:buckets(state.obligations,cutoff.asOf,Math.round(issued*100)),obligations:state.obligations.filter(o=>o.openCents>0),receipts,...(state.ledgerInconsistent?{ledger_inconsistent:state.ledgerInconsistent}:{})});
 });
 return {sections,...cutoff,held_receipt_credit:sections.reduce((n,s)=>n+s.held_receipt_credit,0),billed_balance:sections.reduce((n,s)=>n+s.billed_balance,0)};
}
module.exports={read};
