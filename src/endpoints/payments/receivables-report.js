'use strict';
const ctx=require('../billingEntities/entity-context'),balances=require('./receipt-balances'),v=require('./receipt-values');
const {buckets}=require('../accountsReceivable/obligation-aging');
const {legacyReceiptMethod}=require('./legacy-obligations');
const {availableHeldCents}=require('./receipt-exceptions');
// Read-only report data. Receipt cash and allocated reductions remain separate.
// a2b-D2: the reporting reader (as AR aging), not the command reader: it never refuses a
// client whose ledger is inconsistent; it reports the balance with the flag.
async function read(db,accountId,customerId,options={}){
 const cutoff=await v.databaseCutoffs(db,options),selected=ctx.current();
 const entities=(await ctx.entities(db,accountId)).filter(e=>!selected || e.billing_entity_id===selected),sections=[];
 for(const e of entities)await ctx.run(e.billing_entity_id,async()=>{
  const state=(await balances.readMany(db,{accountId:Number(accountId),entityId:e.billing_entity_id,customerIds:[Number(customerId)]},cutoff))[Number(customerId)];
  // A derived header takes the place of its source only once visible at the
  // knowledge cutoff. Legacy NSF rows withdraw either representation by payment id.
  const {rows:receipts}=await db.raw(`
   WITH headers AS (
    SELECT r.* FROM payment_receipts r
    WHERE r.account_id=:accountId AND r.customer_id=:customerId AND r.billing_entity_id=:entityId
      AND r.receipt_date<=:asOf AND r.created_at<=:recordedThrough
   ), cash AS (
    SELECT r.receipt_id::text, r.account_id,r.customer_id,r.billing_entity_id,r.amount,r.receipt_date,r.method,r.reference,
           r.source_kind,r.source_key,r.reason,r.created_by,r.created_at
    FROM headers r WHERE NOT EXISTS (
     SELECT 1 FROM receipt_events ev WHERE ev.account_id=r.account_id AND ev.receipt_id=r.receipt_id
       AND ev.kind='reversed' AND ev.effective_date<=:asOf AND ev.created_at<=:recordedThrough
    )
    UNION ALL
    SELECT 'payment-' || p.payment_id,p.account_id,p.customer_id,p.billing_entity_id,-p.payment_amount,p.payment_date,
           p.form_of_payment,p.payment_reference_number,'legacy_payment','legacy-payment/' || p.payment_id,
           NULL,p.created_by_user_id,p.created_at::timestamptz
    FROM customer_payments p
    WHERE p.account_id=:accountId AND p.customer_id=:customerId AND p.billing_entity_id=:entityId
      AND p.payment_date<=:asOf AND p.created_at::timestamptz<=CAST(:recordedThrough AS timestamptz)
      AND p.payment_amount<0 AND p.retainer_id IS NULL
      AND COALESCE(p.form_of_payment,'') NOT IN ('Retainer','Prepayment','Receipt application','Receipt credit')
      AND NOT EXISTS (SELECT 1 FROM headers h WHERE h.source_key='legacy-payment/' || p.payment_id)
      AND NOT EXISTS (SELECT 1 FROM ar_applications a WHERE a.account_id=p.account_id AND a.compatibility_payment_id=p.payment_id
                       AND (a.receipt_id IS NOT NULL OR a.credit_id IS NOT NULL))
   )
   SELECT c.* FROM cash c
   WHERE NOT EXISTS (
    SELECT 1 FROM customer_payments x WHERE x.account_id=c.account_id AND x.customer_id=c.customer_id
      AND c.source_kind IN ('legacy_payment','legacy_derived') AND x.payment_amount>0
      AND x.note LIKE '[reversal of payment #' || split_part(c.source_key,'/',2) || ']%'
      AND x.payment_date<=:asOf AND x.created_at::timestamptz<=CAST(:recordedThrough AS timestamptz)
   )
   ${options.start?'AND c.receipt_date>=:start':''}
   ORDER BY c.receipt_date,c.created_at,c.receipt_id
  `,{accountId,customerId,entityId:e.billing_entity_id,...cutoff,start:options.start});
  for(const receipt of receipts)if(receipt.source_kind==='legacy_payment')receipt.method=legacyReceiptMethod(receipt.method);
  // Spendable credit only: a lot held for a check flagged as bounced is blocked (same rule as the statement engine and AR).
  const held=availableHeldCents(state.credits)/100;
  const issued=state.legacy?state.legacy.statementCreditCents/100:state.credits.filter(c=>c.kind==='statement_credit').reduce((n,c)=>n+c.availableCents,0)/100;
  sections.push({billing_entity_id:e.billing_entity_id,business:e.name,...cutoff,billed_balance:state.billedCents/100,held_receipt_credit:held,issued_statement_credit:issued,aging:buckets(state.obligations,cutoff.asOf,Math.round(issued*100)),obligations:state.obligations.filter(o=>o.openCents>0),receipts,...(state.ledgerInconsistent?{ledger_inconsistent:state.ledgerInconsistent}:{})});
 });
 return {sections,...cutoff,held_receipt_credit:sections.reduce((n,s)=>n+s.held_receipt_credit,0),billed_balance:sections.reduce((n,s)=>n+s.billed_balance,0)};
}
module.exports={read};
