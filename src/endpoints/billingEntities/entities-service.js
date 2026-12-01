'use strict';
const crypto=require('crypto');
const { id, text, reason, actionContext }=require('../../utils/ledgerAction');
const { ruleError, lockCustomerLedger }=require('../payments/ledger-helpers');
const context=require('./entity-context');
const {unresolvedReceiptIds}=require('../payments/receipt-exceptions');
const sha=value=>crypto.createHash('sha256').update(value).digest('hex');
const fields=['name','legal_name','contact_name','email','phone','address_line1','address_line2','city','state','postal_code','country','invoice_prefix'];
function validate(body,create=false) {
   const out={};
   for(const key of fields) if(create && ['name','legal_name','invoice_prefix'].includes(key) || Object.hasOwn(body,key)) out[key]=text(body[key],key.replace(/_/g,' '),key==='name'?150:200,['name','legal_name','invoice_prefix'].includes(key));
   if(out.invoice_prefix && !/^[A-Z]{1,12}$/.test(out.invoice_prefix))throw ruleError('Invoice prefix must contain 1–12 uppercase letters.',400);
   if(out.email && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(out.email))throw ruleError('Enter a valid email address.',400);
   for(const key of ['active','is_default']) if(Object.hasOwn(body,key)){if(typeof body[key]!=='boolean')throw ruleError(`${key} must be true or false.`,400);out[key]=body[key];}
   return out;
}
async function lockAccount(trx,accountId,actorId,why) {
   await actionContext(trx,actorId,why);
   await trx.raw('SELECT pg_advisory_xact_lock(260026, ?)',[accountId]);
   await trx('public.accounts').where({account_id:accountId}).forNoKeyUpdate().first();
}
async function create(db,{accountId,actorId,body}) {
   const input=validate(body,true),why=reason(body.reason);
   return db.transaction(async trx=>{
      await lockAccount(trx,accountId,actorId,why);
      if(input.is_default){if(input.active===false)throw ruleError('The default business must be active.',409);await trx('public.billing_entities').where({account_id:accountId,is_default:true}).update({is_default:false,version:trx.raw('version+1'),updated_at:trx.fn.now()});}
      const [entity]=await trx('public.billing_entities').insert({...input,account_id:accountId}).returning('*');
      return {entity};
   });
}
async function hasOpenBalance(trx,accountId,entityId) {
   return context.run(entityId,async()=>{
      const result=await trx.raw(`WITH roots AS(SELECT *,max(invoice_date) OVER(PARTITION BY customer_id) AS last_date FROM customer_invoices WHERE account_id=? AND parent_invoice_id IS NULL)
      SELECT 1 FROM roots r CROSS JOIN LATERAL(SELECT remaining_balance_on_invoice FROM customer_invoices c WHERE c.account_id=r.account_id AND(c.customer_invoice_id=r.customer_invoice_id OR c.parent_invoice_id=r.customer_invoice_id) ORDER BY c.created_at DESC,c.customer_invoice_id DESC LIMIT 1)s WHERE r.invoice_date=r.last_date AND s.remaining_balance_on_invoice<>0 LIMIT 1`,[accountId]);
      if(result.rows.length)return true;
      const held=await trx.raw(`SELECT 1 FROM customer_retainers_and_prepayments r WHERE r.account_id=? AND r.parent_retainer_id IS NULL AND COALESCE((SELECT c.current_amount FROM customer_retainers_and_prepayments c WHERE c.account_id=r.account_id AND c.parent_retainer_id=r.retainer_id ORDER BY c.created_at DESC,c.retainer_id DESC LIMIT 1),r.current_amount)<>0 LIMIT 1`,[accountId]);
      return held.rows.length>0;
   });
}
// Receipt credit lots (held receipt credit and issued statement credit) live in
// client_credit_lots/events. The billed-balance and retainer checks in
// hasOpenBalance do not read them. Transfers and Receive payment require an
// active source business, so credit left behind in a deactivated business
// would be stranded. Same arithmetic as receipt-ledger.creditLotsMany:
// available = lot amount + Σ(event amount × direction).
const cents=value=>Math.round(Number(value || 0)*100);
const money=c=>`$${(c/100).toLocaleString('en-US',{minimumFractionDigits:2,maximumFractionDigits:2})}`;
async function heldClientCredit(trx,accountId,entityId) {
   const lots=await trx('public.client_credit_lots').where({account_id:accountId,billing_entity_id:entityId}).orderBy([{column:'customer_id'},{column:'credit_id'}]);
   if(!lots.length)return [];
   const events=await trx('public.client_credit_events').where({account_id:accountId,billing_entity_id:entityId});
   const deltas=new Map();
   for(const e of events)deltas.set(String(e.credit_id),(deltas.get(String(e.credit_id)) || 0)+cents(e.amount)*Number(e.direction));
   // Credit from a check flagged as bounced can be neither transferred nor refunded until the flag is resolved
   // (credits-router.js transfers, corrections-service.js refund), so the guidance for it differs.
   const availableOf=lot=>cents(lot.amount)+(deltas.get(String(lot.credit_id)) || 0);
   // Only lots that still hold credit can be flagged for this purpose; look their receipts up in bounded batches so a
   // business with a long history cannot exceed PostgreSQL's bind-parameter limit.
   const receiptIds=[...new Set(lots.filter(lot=>lot.kind!=='statement_credit' && lot.origin_receipt_id!=null && availableOf(lot)>0).map(lot=>lot.origin_receipt_id))];
   const flagged=new Set();
   for(let i=0;i<receiptIds.length;i+=1000)for(const receiptId of await unresolvedReceiptIds(trx,accountId,receiptIds.slice(i,i+1000)))flagged.add(receiptId);
   const byClient=new Map();
   for(const lot of lots){
      const available=availableOf(lot);
      if(available<=0)continue;
      const row=byClient.get(Number(lot.customer_id)) || {customerId:Number(lot.customer_id),heldReceiptCents:0,statementCreditCents:0};
      if(lot.kind==='statement_credit')row.statementCreditCents+=available;
      else if(lot.origin_receipt_id!=null && flagged.has(lot.origin_receipt_id))row.flaggedReceiptCents=(row.flaggedReceiptCents || 0)+available;
      else row.heldReceiptCents+=available;
      byClient.set(row.customerId,row);
   }
   if(!byClient.size)return [];
   const names=new Map((await trx('public.customers').where({account_id:accountId}).whereIn('customer_id',[...byClient.keys()]).select('customer_id','display_name'))
      .map(c=>[Number(c.customer_id),c.display_name]));
   return [...byClient.values()].map(r=>({...r,name:names.get(r.customerId) || `Client #${r.customerId}`}));
}
function heldCreditMessage(rows) {
   const held=rows.reduce((n,r)=>n+r.heldReceiptCents,0),issued=rows.reduce((n,r)=>n+r.statementCreditCents,0),flagged=rows.reduce((n,r)=>n+(r.flaggedReceiptCents || 0),0);
   const describe=r=>`${r.name} ${[r.heldReceiptCents?`${money(r.heldReceiptCents)} held receipt credit`:null,r.flaggedReceiptCents?`${money(r.flaggedReceiptCents)} held credit from a check flagged as bounced`:null,r.statementCreditCents?`${money(r.statementCreditCents)} issued statement credit`:null].filter(Boolean).join(' and ')}`;
   const listed=rows.slice(0,10).map(describe).join('; ')+(rows.length>10?`; and ${rows.length-10} more client(s)`:'');
   // Flagged credit can be neither transferred nor refunded (both answer 409), so it must not be sent down those paths.
   const steps=[flagged?'resolve the bounced check first (reverse the flagged receipt and finish its resolution), because credit from a bounced check cannot be transferred or refunded until then':null,
      held?'transfer held receipt credit to another business (Payments & Credits → Credit transfers) or refund it to the client':null,
      issued?'refund issued statement credit or correct the invoice that created it':null].filter(Boolean).join(', and ');
   return `This business still holds ${money(held+issued+flagged)} of client credit: ${listed}. Before deactivating, ${steps}. An inactive business cannot transfer or receive this credit.`;
}
// Work that has not reached a sent statement yet. Finalize refuses an inactive business and the
// database guards refuse edits to its rows, so deactivating would strand it. Counts only, no client names.
async function openWork(trx,accountId,entityId) {
   // Recurring fees are counted once, as prepared recurring charges, not also as unbilled charges.
   const {rows:[found]}=await trx.raw(`SELECT
      (SELECT count(*) FROM public.customer_transactions t WHERE t.account_id=? AND t.customer_invoice_id IS NULL AND t.is_transaction_billable
         AND public.ds2_effective_entity(t.account_id,'customer_transactions',t.transaction_id,t.billing_entity_id)=?
         AND NOT EXISTS(SELECT 1 FROM public.recurring_charge_occurrences o WHERE o.transaction_id=t.transaction_id)) AS charges,
      (SELECT count(*) FROM public.recurring_charge_occurrences o WHERE o.account_id=? AND o.billing_entity_id=? AND o.state='generated') AS occurrences,
      (SELECT count(*) FROM public.statement_drafts d WHERE d.account_id=? AND d.billing_entity_id=? AND d.status IN('prepared','approved')) AS drafts,
      (SELECT count(*) FROM public.recurring_customers p WHERE p.account_id=? AND p.is_recurring_customer_active
         AND public.ds2_effective_entity(p.account_id,'recurring_customers',p.recurring_customer_id,p.billing_entity_id)=?) AS plans`,
      [accountId,entityId,accountId,entityId,accountId,entityId,accountId,entityId]);
   const n=key=>Number(found?.[key] || 0);
   return {charges:n('charges'),occurrences:n('occurrences'),drafts:n('drafts'),plans:n('plans')};
}
const plural=(n,one,many)=>`${n} ${n===1?one:many}`;
function openWorkMessage(work) {
   const found=[
      [work.charges,'unbilled billable charge','unbilled billable charges','bill the work or move it to another business'],
      [work.occurrences,'prepared recurring charge not yet billed','prepared recurring charges not yet billed','bill or skip the prepared recurring charges'],
      [work.drafts,'statement draft waiting for approval','statement drafts waiting for approval','send or discard the statement drafts'],
      [work.plans,'active recurring plan','active recurring plans','end the recurring plans']
   ].filter(([n])=>n>0);
   return `This business still has ${found.map(([n,one,many])=>plural(n,one,many)).join(', ')}. Before deactivating, ${found.map(f=>f[3]).join(', and ')}. An inactive business cannot bill this work.`;
}
async function update(db,{accountId,actorId,entityId,body}) {
   const input=validate(body),why=reason(body.reason),expected=id(body.expectedVersion);
   return db.transaction(async trx=>{
      await lockAccount(trx,accountId,actorId,why);
      const row=await context.requireEntity(trx,accountId,entityId,{active:false});
      if(row.version!==expected)throw ruleError('This business changed. Reload before saving.',409);
      if(input.active===false){
         const credit=await heldClientCredit(trx,accountId,row.billing_entity_id);
         if(credit.length)throw ruleError(heldCreditMessage(credit),409,'ENTITY_HOLDS_CLIENT_CREDIT');
      }
      if(input.active===false && await hasOpenBalance(trx,accountId,row.billing_entity_id))throw ruleError('This business has open balances or held funds. Settle or transfer them before deactivating.',409);
      if(input.active===false){
         const work=await openWork(trx,accountId,row.billing_entity_id);
         if(Object.values(work).some(n=>n>0))throw ruleError(openWorkMessage(work),409,'ENTITY_HAS_OPEN_WORK');
      }
      if(input.active===false && row.is_default || input.is_default===false && row.is_default)throw ruleError('Choose another active default business first.',409);
      if(input.invoice_prefix && input.invoice_prefix!==row.invoice_prefix && await trx('public.billing_entity_invoice_sequences').where({account_id:accountId,billing_entity_id:row.billing_entity_id}).first())throw ruleError('An invoice prefix cannot change after numbering has started.',409);
      if(input.is_default){if(input.active===false || !row.active && input.active!==true)throw ruleError('The default business must be active.',409);await trx('public.billing_entities').where({account_id:accountId,is_default:true}).whereNot({billing_entity_id:row.billing_entity_id}).update({is_default:false,version:trx.raw('version+1'),updated_at:trx.fn.now()});}
      const [entity]=await trx('public.billing_entities').where({account_id:accountId,billing_entity_id:row.billing_entity_id,version:expected}).update({...input,version:expected+1,updated_at:trx.fn.now()}).returning('*');
      return {entity};
   });
}
async function addAlias(db,{accountId,actorId,entityId,body}) {
   const alias=text(body.alias,'Tracker spelling',200),why=reason(body.reason);
   return db.transaction(async trx=>{await lockAccount(trx,accountId,actorId,why);const e=await context.requireEntity(trx,accountId,entityId);const normalized=(await trx.raw('SELECT public.ds2_normalize_entity(?) AS value',[alias])).rows[0].value;
      if(!normalized)throw ruleError('The alias needs letters or numbers.',400);
      const matches=(await trx.raw('SELECT public.ds2_entity_match(?,?) AS ids',[accountId,alias])).rows[0].ids;
      if(matches.some(n=>n!==e.billing_entity_id))throw ruleError('This spelling already identifies another business.',409);
      const [row]=await trx('public.billing_entity_aliases').insert({account_id:accountId,billing_entity_id:e.billing_entity_id,alias,source:'admin',reason:why}).returning('*');return {alias:row};});
}
async function removeAlias(db,{accountId,actorId,entityId,aliasId,body}) {
   const why=reason(body.reason);
   return db.transaction(async trx=>{await lockAccount(trx,accountId,actorId,why);await context.requireEntity(trx,accountId,entityId,{active:false});const row=await trx('public.billing_entity_aliases').where({account_id:accountId,billing_entity_id:id(entityId),alias_id:id(aliasId)}).first();if(!row)throw ruleError('Alias not found.',404);
      if(await trx('public.timesheet_entries').where({account_id:accountId}).whereRaw('public.ds2_normalize_entity(entity)=?',[row.normalized_alias]).first())throw ruleError('This spelling is already used by tracker evidence and cannot be removed.',409);
      await trx('public.billing_entity_aliases').where({alias_id:row.alias_id}).delete();return {message:'Unused alias removed.'};});
}
async function sourceRow(db,review) {
   const key=review.table_name==='timesheet_entries'?'timesheet_entry_id':'transaction_id';
   return db(`public.${review.table_name}`).select('*',db.raw("encode(sha256(convert_to((to_jsonb(r)-'billing_entity_id')::text,'UTF8')),'hex') AS source_hash")).from(`public.${review.table_name} as r`).where({'r.account_id':review.account_id,[`r.${key}`]:review.record_id}).first();
}
async function reviews(db,accountId,{limit=100,offset=0}={}) {
   const base=db('public.billing_entity_reviews as r').where('r.account_id',accountId).whereNotExists(db('public.billing_entity_resolutions as s').select(db.raw('1')).whereRaw('s.review_id=r.review_id'))
      .whereNotExists(db('public.legacy_billing_scopes as s').select(db.raw('1')).whereRaw('s.account_id=r.account_id AND s.table_name=r.table_name AND s.record_id=r.record_id'))
      // Review evidence outlives a deleted source. Exclude those rows before
      // counting/paging, rather than creating empty pages in the active queue.
      .where(function(){this.where(function(){this.where('r.table_name','timesheet_entries').whereExists(db('public.timesheet_entries as t').select(db.raw('1')).whereRaw('t.account_id=r.account_id AND t.timesheet_entry_id=r.record_id'));})
         .orWhere(function(){this.where('r.table_name','customer_transactions').whereExists(db('public.customer_transactions as t').select(db.raw('1')).whereRaw('t.account_id=r.account_id AND t.transaction_id=r.record_id'));});});
   const count=await base.clone().count({n:'*'}).first();const rows=await base.select('r.*').orderBy('r.review_id').limit(limit).offset(offset);
   const data=[];for(const r of rows){const source=await sourceRow(db,r);if(source)data.push({...r,sourceHash:source.source_hash,source});}
   return {reviews:data,totalCount:Number(count.n)};
}
async function resolve(db,{accountId,actorId,reviewId,body}) {
   const why=reason(body.reason),expected=text(body.expectedSourceHash,'Source version',64);
   return db.transaction(async trx=>{await lockAccount(trx,accountId,actorId,why);const review=await trx('public.billing_entity_reviews').where({account_id:accountId,review_id:id(reviewId)}).first();if(!review)throw ruleError('Review entry not found.',404);
      const e=await context.requireEntity(trx,accountId,body.entityId);if(review.customer_id)await lockCustomerLedger(trx,accountId,review.customer_id);
      if(await trx('public.billing_entity_resolutions').where({review_id:review.review_id}).first())throw ruleError('This entry was already resolved. Refresh the review queue.',409);
      if(await trx('public.legacy_billing_scopes').where({account_id:accountId,table_name:review.table_name,record_id:review.record_id}).first())throw ruleError('Legacy work was released to its opening business. Use reasoned work reassignment to move it.',409);
      const row=await sourceRow(trx,review);if(!row)throw ruleError('Source entry no longer exists.',404);if(row.source_hash!==expected)throw ruleError('This entry changed. Reload before choosing its business.',409);
      if(review.table_name==='customer_transactions' && row.customer_invoice_id || review.table_name==='timesheet_entries' && (row.is_processed || row.is_deleted))throw ruleError('This entry has already been processed or issued.',409);
      await trx(`public.${review.table_name}`).where({account_id:accountId,[review.table_name==='timesheet_entries'?'timesheet_entry_id':'transaction_id']:review.record_id}).update({billing_entity_id:e.billing_entity_id,...(review.table_name==='timesheet_entries'?{hold_reason:null}:{})});
      const [resolution]=await trx('public.billing_entity_resolutions').insert({account_id:accountId,customer_id:review.customer_id,review_id:review.review_id,billing_entity_id:e.billing_entity_id,reason:why,source_sha256:expected}).returning('*');
      return {resolution,message:'Business chosen. This work is ready for the existing billing review.'};});
}
async function classifyTracker(db,rows) {
   for(const row of rows){const ids=(await db.raw('SELECT public.ds2_entity_match(?,?) AS ids',[row.account_id,row.entity])).rows[0].ids;
      if(ids.length===1)row.billing_entity_id=ids[0];else {row.billing_entity_id=null;row.hold_reason=ids.length?'entity_ambiguous':'entity_unknown';}}
   return rows;
}
async function captureTrackerReviews(db,rows) {
   for(const row of rows)if(!row.billing_entity_id){const ids=(await db.raw('SELECT public.ds2_entity_match(?,?) AS ids',[row.account_id,row.entity])).rows[0].ids;await db('public.billing_entity_reviews').insert({account_id:row.account_id,customer_id:row.suggested_customer_id,table_name:'timesheet_entries',record_id:row.timesheet_entry_id,raw_entity:row.entity,candidate_ids:ids,source_sha256:sha(JSON.stringify(row)),reason_code:ids.length?'entity_ambiguous':'entity_unknown'}).onConflict(['account_id','table_name','record_id']).ignore();}
}
module.exports={validate,create,update,addAlias,removeAlias,reviews,resolve,classifyTracker,captureTrackerReviews,lockAccount,hasOpenBalance,heldClientCredit,sha};
