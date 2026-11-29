'use strict';
const {randomUUID}=require('crypto');
const ledger=require('./receipt-ledger'),v=require('./receipt-values');
const ctx=require('../billingEntities/entity-context');
const {ruleError}=require('./ledger-helpers');
async function protect(trx,accountId,paymentId){
 if(!trx.client)return;
 const linked=await trx('ar_applications as a').leftJoin('client_credit_lots as c','c.credit_id','a.credit_id').join('payment_receipts as r',function(){this.on('r.receipt_id',trx.raw('coalesce(a.receipt_id,c.origin_receipt_id)'));}).where({'a.account_id':Number(accountId),'a.compatibility_payment_id':Number(paymentId),'r.source_kind':'manual'}).select('r.receipt_id').first();
 if(linked)throw ruleError(`Receipt #${linked.receipt_id} owns this application. Use its application correction or reverse the complete receipt.`,409,'RECEIPT_APPLICATION_LOCKED');
}
const legacyReversalKey = (id, kind) => `legacy-payment-reversal/${id}/${kind}`;
// The opening stored net balances. Only an exact reduction in its manifest
// identifies the original charge. Keep any other restored debt in unknown age.
async function reopenLegacyPayment(trx, base, manifest, paymentId, reversal, carrierId, date) {
   const original = manifest.paymentSources?.find(p => p.payment_id === Number(paymentId));
   if (!original || Number(original.payment_amount) >= 0) return;

   const exact = manifest.exactReductions?.find(r => r.paymentId === original.payment_id);
   const invoice = exact && manifest.sources.find(i => i.customer_invoice_id === exact.invoiceId);
   const total = v.cents(reversal.payment_amount);
   const known = invoice ? Math.min(exact.amountCents, total) : 0;
   for (const [amount, source] of [[known, invoice], [total - known, null]]) {
      if (!amount) continue;
      const kind = source ? 'legacy_reconstructed' : 'legacy_unresolved';
      const [obligation] = await trx('ar_obligations').insert({
         ...base, original_invoice_id: source?.customer_invoice_id ?? null,
         source_key: legacyReversalKey(reversal.payment_id, kind),
         source_kind: kind, amount: v.dollars(amount), effective_date: date,
         obligation_date: source ? v.day(source.invoice_date) : null,
         due_date: source?.due_date ? v.day(source.due_date) : null,
         derivation_label: `Reversal of legacy payment #${paymentId} from opening manifest`
      }).returning('obligation_id');
      await trx('ar_obligation_carriers').insert({
         ...base, obligation_id: obligation.obligation_id, invoice_id: carrierId, effective_date: date
      });
   }
}
async function cancelReopenedObligations(trx, scope, reversalId) {
   const base = ledger.base(scope);
   const obligations = await trx('ar_obligations').where(base).whereIn('source_key', [
      legacyReversalKey(reversalId, 'legacy_reconstructed'), legacyReversalKey(reversalId, 'legacy_unresolved')
   ]);
   for (const obligation of obligations) {
      const carrier = await trx('ar_obligation_carriers').where({ ...base, obligation_id: obligation.obligation_id })
         .orderBy('carrier_id', 'desc').first();
      // The opening already includes the check. Offset only the NSF's own debt.
      await ledger.application(trx, scope, {
         obligation: { ...obligation, carrying_invoice_id: carrier?.invoice_id },
         amountCents: v.cents(obligation.amount), date: v.day(obligation.effective_date), compatibility: false,
         sourceKind: 'legacy_reversal_cancellation', sourceKey: `cancel/${obligation.source_key}`,
         reason: `Cancel reopened debt after deleting NSF #${reversalId}`
      });
   }
   return obligations.length > 0;
}
const reversalReason=(kind,id)=>`Legacy ${kind} reversal #${id}`;
async function restorePaymentApplications(trx,base,paymentId,reversalId){
 // An NSF can reverse several allocations, each with its own effective date.
 const reversals=await trx('ar_applications as r')
  .join('ar_applications as a','a.application_id','r.reversal_of')
  .where({
   'a.account_id':base.account_id,'a.customer_id':base.customer_id,'a.billing_entity_id':base.billing_entity_id,
   'a.compatibility_payment_id':paymentId,'r.direction':-1,'r.compatibility_payment_id':null,
   'r.reason':reversalReason('payment',reversalId)
  })
  .select('r.*','a.source_kind as original_kind');
 if(!reversals.length)return false;
 await trx('ar_applications').insert(reversals.map(r=>({
  ...base,obligation_id:r.obligation_id,receipt_id:r.receipt_id,credit_id:r.credit_id,amount:r.amount,
  source_kind:r.original_kind,source_key:`restore/${r.application_id}`,compatibility_payment_id:paymentId,
  carrying_invoice_id:r.carrying_invoice_id,effective_date:r.effective_date,reason:`Restore payment after deleting NSF #${reversalId}`
 })));
 return true;
}
async function sync(trx,kind,row,{removed=false,reverseOf=null,carrierId=null,deletedReversal=null}={}){
 if(!trx.client || !row || (!row.customer_invoice_id && !deletedReversal))return;
 const entityId=ctx.current() || deletedReversal?.billing_entity_id || row.billing_entity_id;if(!entityId)return;
 const scope={accountId:Number(row.account_id),customerId:Number(row.customer_id),entityId:Number(entityId)},base=ledger.base(scope);
 const derivation=await trx('ar_derivations').where(base).first();
 if(!derivation)return;
 const key=kind==='payment'?'compatibility_payment_id':'compatibility_writeoff_id',recordId=kind==='payment'?row.payment_id:row.writeoff_id;
 if(deletedReversal && await cancelReopenedObligations(trx,scope,deletedReversal.payment_id))return;
 if(!row.customer_invoice_id)return;
 if(deletedReversal && await restorePaymentApplications(trx,base,recordId,deletedReversal.payment_id))return;
 const signed=Math.round(Number(kind==='payment'?row.payment_amount:row.writeoff_amount)*100);
 // A pre-subledger NSF has no reversal rows. Allocate from its payment date.
 const date=v.day(deletedReversal?.payment_date ?? (kind==='payment'?row.payment_date:row.writeoff_date));
 const why=reverseOf?reversalReason(kind,recordId):`Legacy ${kind} ${removed?'removal':deletedReversal?'restoration':'application'} #${recordId}`;
 const existing=await trx('ar_applications').where({...base,[key]:reverseOf || recordId,direction:1}).whereNotExists(trx('ar_applications as r').select(trx.raw('1')).whereRaw('r.reversal_of=ar_applications.application_id'));
 if(!removed && !reverseOf && existing.reduce((n,a)=>n+v.cents(a.amount),0)===-signed && existing.every(a=>v.day(a.effective_date)===date))return;
 for(const app of existing)await ledger.reverseApplication(trx,scope,app,{date:date<v.day(app.effective_date)?v.day(app.effective_date):date,actorId:row.created_by_user_id,reason:why,compatibility:false});
   if (reverseOf && !existing.length) {
      await reopenLegacyPayment(trx, base, derivation.manifest, reverseOf, row, carrierId, date);
   }
 if(removed || reverseOf)return;
 if(signed>=0)return;
 let left=-signed;
 const state=await ledger.read(trx,scope);
 for(const o of state.obligations){const amount=Math.min(left,o.openCents);if(amount<=0)continue;left-=amount;
  await trx('ar_applications').insert({...base,obligation_id:o.obligation_id,amount:v.dollars(amount),source_kind:row.retainer_id?'retainer_draw':`legacy_${kind}`,source_key:`compatibility/${kind}/${recordId}/${randomUUID()}`,[key]:recordId,
   carrying_invoice_id:o.carrying_invoice_id || o.original_invoice_id,effective_date:date<v.day(o.effective_date)?v.day(o.effective_date):date,reason:why});
 }
 if(left)throw ruleError('The payment or write-off does not reconcile to the remaining obligations. Refresh Account Audit.',409);
}
module.exports={protect,sync};
