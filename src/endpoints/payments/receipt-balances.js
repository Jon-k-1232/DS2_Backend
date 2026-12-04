'use strict';
const { readCheckpoint } = require('../../utils/cooperative');
// Read projection for reporting. The command reader and its full fingerprint
// remain unchanged. AR needs balances/ages, never a mutation authorization token.
const v=require('./receipt-values'),legacy=require('./legacy-obligations');
const {creditLotsMany,derivedAtExact,derivedBy}=require('./receipt-ledger');
const group=rows=>{const out=new Map();for(const row of rows){if(!out.has(row.customer_id))out.set(row.customer_id,[]);out.get(row.customer_id).push(row);}return out;};
async function readMany(trx,{accountId,entityId,customerIds},options={}){
 const cutoff=await v.databaseCutoffs(trx,options);
 const scope={account_id:accountId,billing_entity_id:entityId};
 const query=table=>trx(table).where(scope).whereIn('customer_id',customerIds);
 const visible=table=>query(table).where('effective_date','<=',cutoff.asOf).where('created_at','<=',cutoff.recordedThrough);
 const derivations=new Map((await query('ar_derivations').select('*',derivedAtExact(trx))).map(d=>[d.customer_id,d]));
 // Compared at PostgreSQL's microsecond precision, exactly like the SQL that filters the opening obligations by created_at.
 const current=id=>{const d=derivations.get(id);return d && cutoff.asOf>=v.day(d.as_of) && derivedBy(d,cutoff.recordedThrough);};
 const obligations=group(await trx('ar_obligations as o').leftJoin('public.customer_invoices as i','i.customer_invoice_id','o.original_invoice_id')
  .where({'o.account_id':accountId,'o.billing_entity_id':entityId}).whereIn('o.customer_id',customerIds)
  .where('o.effective_date','<=',cutoff.asOf).where('o.created_at','<=',cutoff.recordedThrough)
  .select('o.*','i.invoice_number').orderBy([{column:'o.obligation_date',nulls:'last'},{column:'o.original_invoice_id'},{column:'o.obligation_id'}]));
 const applications=group(await visible('ar_applications').orderBy('application_id'));
 const carriers=await visible('ar_obligation_carriers').orderBy('carrier_id'),carrierMap=new Map(carriers.map(c=>[c.obligation_id,c.invoice_id]));
 // A report reads the credit as it stood on its date: a flag raised after the as-of date does not block it there.
 const credits=await creditLotsMany(trx,{accountId,entityId,customerIds},{...cutoff,exceptionsAsOf:true});
 const missing=customerIds.filter(id=>!derivations.has(id));
 const sourceQuery=table=>trx(table).where({account_id:accountId}).whereIn('customer_id',missing);
 const invoices=group(missing.length?await sourceQuery('customer_invoices').select('*',legacy.createdAtExact(trx)).orderBy('customer_invoice_id'):[]);
 const payments=group(missing.length?await sourceQuery('customer_payments').select('*',legacy.createdAtExact(trx)).orderBy('payment_id'):[]);
 const retainers=group(missing.length?await sourceQuery('customer_retainers_and_prepayments').whereNull('parent_retainer_id').orderBy('retainer_id'):[]);
 const writeOffs=group(missing.length?await sourceQuery('customer_writeoffs').whereNotNull('customer_invoice_id').select('*',legacy.createdAtExact(trx)).orderBy('writeoff_id'):[]);
 // a2b-D2: subledger clients are checked for an orphan absorption marker too, from the
 // statement chains visible at the cutoff. The flag isolates the client; it never fails the read.
 const inconsistent=await legacy.subledgerInconsistencies(trx,accountId,customerIds.filter(id=>derivations.has(id)),cutoff);
 const flag=id=>inconsistent[id]?{ledgerInconsistent:inconsistent[id]}:{};
 const out={};
 const checkpoint = readCheckpoint();
 for(const customerId of customerIds){
  if (checkpoint) await checkpoint();
  const lots=credits[customerId];
  if(!current(customerId)){
   const d=derivations.get(customerId);
   if(d){
      out[customerId]={...legacy.projectHistory({accountId,customerId,entityId},d.manifest,cutoff,obligations.get(customerId)||[],applications.get(customerId)||[],lots),...flag(customerId)};
      continue;
   }
   const opening=await legacy.plan(trx,{accountId,customerId,entityId},cutoff,{invoices:invoices.get(customerId)||[],paymentSources:payments.get(customerId)||[],retainerSources:retainers.get(customerId)||[],writeOffSources:writeOffs.get(customerId)||[]});
   out[customerId]={...cutoff,derived:false,obligations:opening.obligations.map((o,i)=>({...o,obligation_id:`legacy-${i}`,amount:v.dollars(o.openCents),carrying_invoice_id:null})),credits:lots,legacy:opening,billedCents:opening.billedCents,reconstructed:true,
    ...(opening.ledgerInconsistent?{ledgerInconsistent:opening.ledgerInconsistent}:{})};
  }else{
   const apps=applications.get(customerId)||[],deltas=new Map();
   for(const a of apps)deltas.set(a.obligation_id,(deltas.get(a.obligation_id)||0)+v.cents(a.amount)*a.direction);
   const open=(obligations.get(customerId)||[]).map(o=>({...o,openCents:v.cents(o.amount)-(deltas.get(o.obligation_id)||0),carrying_invoice_id:carrierMap.get(o.obligation_id)||o.original_invoice_id}));
   out[customerId]={...cutoff,derived:true,obligations:open,applications:apps,credits:lots,billedCents:open.reduce((n,o)=>n+o.openCents,0)-lots.filter(c=>c.kind==='statement_credit').reduce((n,c)=>n+c.availableCents,0),reconstructed:open.some(o=>o.source_kind.startsWith('legacy')),...flag(customerId)};
  }
 }
 return out;
}
module.exports={readMany};
