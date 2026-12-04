'use strict';
const {day,today,cents,dollars}=require('./receipt-values');
const {sha}=require('../billingEntities/entities-service');
const money=n=>Math.round(Number(n || 0)*100);
// Maps the legacy free-text form_of_payment onto the payment method codes (payment-methods.js); anything unrecognised is 'other'.
const legacyReceiptMethod=text=>{
 const form=String(text ?? '');
 if(/check/i.test(form))return 'check';
 if(/cash/i.test(form))return 'cash';
 if(/\bach\b/i.test(form))return 'ach';
 if(/credit[\s_-]*card/i.test(form))return 'credit_card';
 if(/debit[\s_-]*card/i.test(form))return 'debit_card';
 return 'other';
};
const recorded=row=>new Date(at(row));
// A JavaScript Date keeps only milliseconds, PostgreSQL keeps microseconds. Instants are compared as fixed-width UTC text with six
// fractional digits, so two rows written inside one millisecond still order and cut off exactly as the database orders them.
const instant=value=>{
 if(value instanceof Date)return value.toISOString().replace(/\.(\d{3})Z$/,'.$1000Z');
 const m=/^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?Z?$/.exec(String(value));
 return m?`${m[1]}T${m[2]}.${(m[3] || '').padEnd(6,'0')}Z`:instant(new Date(value));
};
const at=row=>{const saved=row.created_at_exact || row.created_at;return saved==null?'':instant(saved);};
const byRecording=(a,b)=>(at(a)<at(b)?-1:at(a)>at(b)?1:0) || a.customer_invoice_id-b.customer_invoice_id;
const isParent=r=>r.parent_invoice_id==null || r.parent_invoice_id===r.customer_invoice_id;
const candidateOf=p=>({original_invoice_id:p.customer_invoice_id,invoice_number:p.invoice_number,obligation_date:day(p.invoice_date),due_date:p.due_date?day(p.due_date):null,
 grossCents:money(p.total_charges),adjustmentCents:money(p.total_write_offs),faceCents:Math.max(0,money(p.total_charges)+money(p.total_write_offs))});
// The carried opening is authoritative. Incremental charge components supply
// its age distribution. Reductions with incomplete linkage use disclosed FIFO;
// an unexplained positive residual is explicitly unresolved, never fictitious cash.
function derive(invoices,billedCents,{asOf=today(),payments=[]}={}){
 const parents=invoices.filter(r=>isParent(r) && day(r.invoice_date)<=asOf)
 .sort((a,b)=>day(a.invoice_date).localeCompare(day(b.invoice_date)) || at(a).localeCompare(at(b)) || a.customer_invoice_id-b.customer_invoice_id);
 const candidates=parents.map(candidateOf).filter(p=>p.faceCents>0);
 const gross=candidates.reduce((s,p)=>s+p.faceCents,0),target=Math.max(0,billedCents);
 let reductions=Math.max(0,gross-target);
 const exactReductions=[];
 const remaining=candidates.map(p=>({...p,openCents:p.faceCents}));
 // Lookups by id, first row wins (what Array.find returned); one pass each instead of a scan per payment.
 const firstBy=(rows,key)=>{const out=new Map();for(const r of rows)if(!out.has(r[key]))out.set(r[key],r);return out;};
 const invoiceById=firstBy(invoices,'customer_invoice_id'),parentById=firstBy(parents,'customer_invoice_id'),openById=firstBy(remaining,'original_invoice_id');
 for(const payment of payments){
  if(Number(payment.payment_amount)>=0 || !payment.customer_invoice_id)continue;
  const snapshot=invoiceById.get(payment.customer_invoice_id),root=parentById.get(snapshot?.parent_invoice_id || snapshot?.customer_invoice_id);
  // A balance-forward carrier cannot prove which old debt was paid. Only an
  // independently issued charge with no brought-forward balance is exact.
  if(!root || money(root.beginning_balance)!==0)continue;
  const target=openById.get(root.customer_invoice_id);if(!target)continue;
  const applied=Math.min(target.openCents,reductions,-money(payment.payment_amount));if(applied<=0)continue;
  target.openCents-=applied;reductions-=applied;exactReductions.push({paymentId:payment.payment_id,invoiceId:root.customer_invoice_id,amountCents:applied});
 }
 const obligations=remaining.flatMap(p=>{const applied=Math.min(reductions,p.openCents);reductions-=applied;return p.openCents>applied?[{...p,openCents:p.openCents-applied,source_kind:'legacy_reconstructed',derivation_label:'Reconstructed opening; exact independent links then oldest-first estimate'}]:[];});
 const residual=Math.max(0,target-gross);
 if(residual)obligations.push({original_invoice_id:parents[0]?.customer_invoice_id || null,invoice_number:parents[0]?.invoice_number || 'Unresolved legacy opening',obligation_date:parents[0]?day(parents[0].invoice_date):null,due_date:null,faceCents:residual,openCents:residual,source_kind:'legacy_unresolved',derivation_label:parents.length?'Legacy unresolved opening; oldest verifiable statement date':'Legacy unresolved opening; unknown age'});
 return {version:2,asOf,billedCents,statementCreditCents:Math.max(0,-billedCents),incrementalChargeCents:gross,inferredReductionCents:Math.max(0,gross-target)-exactReductions.reduce((n,r)=>n+r.amountCents,0),exactReductions,unresolvedCents:residual,obligations,
  basis:'Reconstructed opening only. Original statement charges exclude balance forward. Historical reductions are a disclosed FIFO estimate, not newly recorded cash.',sources:invoices};
}
// Statement numbers named by a row's `[absorbed_by:NUMBER@date]` markers.
const {absorberNumbers,carriedByAbsorber}=require('../invoice/absorptionMarkers');
// Parents of these rows that a marker names. `invoices` is one client's ledger in one
// business (the entity views scope it), so an absorber is resolved inside that scope.
const absorbersOf=(row,invoices)=>absorberNumbers(row).map(n=>invoices.find(i=>isParent(i) && i.invoice_number===n)).filter(Boolean);
// a2b-D2, as the engine and Account Audit: a chain carried by an existing absorber is not counted.
const uncarried=(chains,invoices)=>{const numbers=new Set(invoices.filter(isParent).map(i=>i.invoice_number));return chains.filter(t=>!carriedByAbsorber([t.parent,t.latestRow],numbers));};
// Evidence a replay may use: rows recorded by the cutoff. A statement recorded later
// (for example the absorber an orphan marker names) never changes an earlier answer.
const knownBy=(invoices,recordedThrough)=>{const cutoff=instant(recordedThrough);return invoices.filter(r=>at(r)<=cutoff);};
// Every chain on the newest invoice_date with its latest snapshot: the balance the
// Create Invoice engine and Account Audit report, marked or not.
function newestChains(rows){
 const parents=rows.filter(isParent),newest=parents.map(r=>day(r.invoice_date)).sort().slice(-1)[0];
 return parents.filter(p=>day(p.invoice_date)===newest).map(parent=>{
  // Like payment-logic getLatestChainRow: the latest child snapshot, else the parent.
  const latestRow=rows.filter(r=>!isParent(r) && r.parent_invoice_id===parent.customer_invoice_id).sort(byRecording).slice(-1)[0] || parent;
  return {parent,latestRow,remaining:Number(latestRow.remaining_balance_on_invoice) || 0};
 });
}
// a2b-D2: a current chain marked absorbed by a statement that does not exist for this
// client and business is a ledger inconsistency. Its balance still counts in every view;
// the client is flagged so account-wide reads isolate it instead of failing.
// `rows` are the chains visible at the cutoff; absorbers resolve against `invoices`, the
// ledger recorded by the cutoff (an absorber may carry a later invoice date).
function ledgerInconsistency(rows,invoices=rows){
 const orphans=newestChains(rows).filter(t=>{const named=[...absorberNumbers(t.parent),...absorberNumbers(t.latestRow)];
  return named.length && !named.some(n=>invoices.some(i=>isParent(i) && i.invoice_number===n));});
 if(!orphans.length)return null;
 return {code:'ABSORBED_WITHOUT_ABSORBER',invoiceNumbers:orphans.map(t=>t.parent.invoice_number),openCents:orphans.reduce((n,t)=>n+money(t.remaining),0),
  message:'A current statement is marked absorbed by a statement that cannot be found. Its balance is reported as it stands. Repair the client ledger (see Account Audit) before posting new money.'};
}
// Renders created_at as the UTC wall clock of the instant it was written. The column is timestamp WITHOUT time zone and holds the
// writer's session-zone clock, so it is cast to timestamptz in that same zone first. `recorded` then reads the text as UTC.
// LIMITATION: the application never sets a session zone (src/utils/db.js), so every writer and reader shares the server's default
// zone and the cast is exact. A row written by a session with a DIFFERENT zone carries no provenance and cannot be recovered here.
const createdAtExact=db=>db.raw("(created_at::timestamptz AT TIME ZONE 'UTC')::text AS created_at_exact");
// What the chain held on the as-of date, as known at the recorded-through instant.
// - The chain's CURRENT state is its newest unmarked row (a child snapshot, or the parent when it has none). The parent mirror makes
//   an unlocked parent show that same current balance, so the parent is never read as the pre-payment balance.
// - A posting not yet visible at the cutoff is taken back out of that current state. A payment is visible once it is effective
//   (payment date on or before the as-of date) AND recorded (by the recorded-through instant), and so is the snapshot that
//   carries it; a snapshot with no payment is effective on its recording day.
// - Absorption zeroes a chain; it only counts once the absorbing statement is effective AND recorded by the cutoff. Before that, a
//   chain zeroed in place (no earlier snapshot survives) held its own statement amount less its own visible payments and write-offs
//   (each one counts only when its date is on or before the as-of date AND it was recorded by the cutoff); the carrier's beginning
//   balance only reconciles the group (see `carried`).
function historicalBalance(invoices,{asOf,recordedThrough,payments=[],writeOffs=[]}){
 const known=instant(recordedThrough);
 const eligible=invoices.filter(r=>day(r.invoice_date)<=asOf && at(r)<=known);
 const roots=eligible.filter(isParent),latestDate=roots.map(r=>day(r.invoice_date)).sort().slice(-1)[0];
 const chain=root=>r=>r.customer_invoice_id===root.customer_invoice_id || r.parent_invoice_id===root.customer_invoice_id;
 // An orphan marker leaves its balance standing. A real absorber takes over only
 // when both its statement date and its recording are visible.
 const carriers=r=>absorbersOf(r,invoices);
 const absorbed=r=>carriers(r).some(i=>day(i.invoice_date)<=asOf && at(i)<=known);
 const closingRow=r=>carriers(r).some(i=>at(i)<=known) ||
  (money(r.remaining_balance_on_invoice)===0 && carriers(r).length>0);
 const paid=new Map();
 for(const p of payments)if(p.customer_invoice_id)paid.set(p.customer_invoice_id,[...(paid.get(p.customer_invoice_id) || []),p]);
 const seen=p=>day(p.payment_date)<=asOf && at(p)<=known;
 const visible=r=>at(r)<=known && (paid.has(r.customer_invoice_id)?paid.get(r.customer_invoice_id).every(seen):require('../invoice/billingDate').billingDateToday(recorded(r))<=asOf);
 const paymentsOf=(r,all=true)=>(paid.get(r.customer_invoice_id) || []).filter(p=>all || seen(p)).reduce((n,p)=>n+money(p.payment_amount),0);
 // A write-off is dated evidence like a payment (negative amount, linked to the chain row it was posted on).
 const seenWriteOff=w=>day(w.writeoff_date)<=asOf && at(w)<=known;
 const writeOffsOf=(r,all=true)=>writeOffs.filter(w=>w.customer_invoice_id===r.customer_invoice_id && (all || seenWriteOff(w))).reduce((n,w)=>n+money(w.writeoff_amount),0);
 // What a snapshot posted: its payments, else the step from the row before it.
 const posted=(r,previous)=>paid.has(r.customer_invoice_id)?paymentsOf(r):money(r.remaining_balance_on_invoice)-money(previous?.remaining_balance_on_invoice);
 // A chain zeroed in place held its own statement amount (total_amount_due is never rewritten by absorption) less the payments
 // linked to its rows that were visible. The carrier's beginning balance, less chains with surviving history, must equal the sum of
 // the group's own amounts, linked payments and linked write-offs (all of them: that is what the carrier reconciles against). Only a
 // difference no dated record explains (for example an unlinked write-off) goes to the first zeroed chain, and only when every
 // chain of the group is recorded, so a later chain's debt is never assigned to an earlier one. A dated adjustment itself is never
 // taken from this residual: it lowers the chain only from the cutoff that sees it (`own(root,false)`).
 const carried=(root,carrier)=>{
  const group=invoices.filter(i=>isParent(i) && i.customer_invoice_id!==carrier.customer_invoice_id && invoices.some(r=>chain(i)(r) && absorberNumbers(r).includes(carrier.invoice_number))).sort((a,b)=>a.customer_invoice_id-b.customer_invoice_id);
  const zeroed=group.filter(g=>!invoices.some(r=>chain(g)(r) && !closingRow(r)));
  const own=(g,all)=>money(g.total_amount_due)+invoices.filter(chain(g)).reduce((n,r)=>n+paymentsOf(r,all)+writeOffsOf(r,all),0);
  const survivors=group.filter(g=>!zeroed.includes(g)).reduce((n,g)=>n+money(invoices.filter(chain(g)).filter(r=>!closingRow(r)).sort(byRecording).slice(-1)[0]?.remaining_balance_on_invoice),0);
  if(at(carrier)>known)return own(root,false);
  const residual=money(carrier.beginning_balance)-survivors-zeroed.reduce((n,g)=>n+own(g,true),0);
  return own(root,false)+(zeroed[0]===root && zeroed.every(g=>eligible.includes(g))?residual:0);
 };
 const balance=root=>{
  const rows=invoices.filter(chain(root)).sort(byRecording),live=rows.filter(r=>!closingRow(r));
  if(absorbed(root))return 0;
  const closing=eligible.filter(r=>chain(root)(r) && absorbed(r)).sort(byRecording).slice(-1)[0];
  const newest=live.filter(r=>eligible.includes(r) && (isParent(r) || visible(r))).slice(-1)[0];
  if(closing && (!newest || byRecording(newest,closing)<0))return 0;
  if(live.length){
   const hidden=live.filter(r=>!isParent(r) && !visible(r));
   return money(live[live.length-1].remaining_balance_on_invoice)-hidden.reduce((n,r)=>n+posted(r,live[live.indexOf(r)-1]),0);
  }
  const [carrier]=carriers(root);
  return carrier?carried(root,carrier):0;
 };
 return roots.filter(r=>day(r.invoice_date)===latestDate).reduce((sum,root)=>sum+balance(root),0);
}
function openingAt(manifest,cutoff){
   const savedThrough=instant(cutoff.recordedThrough);
   const known=row=>at(row)<=savedThrough;
   const payments=(manifest.paymentSources || []).filter(p=>known(p) && day(p.payment_date)<=cutoff.asOf);
   return derive(manifest.sources.filter(known),historicalBalance(manifest.sources,{...cutoff,payments:manifest.paymentSources || [],writeOffs:manifest.writeOffSources || []}),{...cutoff,payments});
}
// The manifest owns the pre-conversion baseline. Later subledger writes have
// stable target IDs, even when FIFO reconstruction changes the opening row order.
const openingKey=o=>o.source_kind+'/'+o.original_invoice_id;
function projectHistory(scope,manifest,cutoff,rows,applications,credits){
   const opening=openingAt(manifest,cutoff);
   const obligations=opening.obligations.map((o,i)=>({...o,obligation_id:`legacy-${i}`,amount:dollars(o.openCents),carrying_invoice_id:null}));
   const bySource=new Map(obligations.map(o=>[openingKey(o),o]));
   const deltas=new Map();
   for(const a of applications)deltas.set(a.obligation_id,(deltas.get(a.obligation_id) || 0)+cents(a.amount)*a.direction);
   for(const row of rows){
      if(row.source_key.startsWith('legacy/')){
         const target=bySource.get(openingKey(row));
         if(target)target.openCents-=deltas.get(row.obligation_id) || 0;
      }else{
         obligations.push({...row,openCents:cents(row.amount)-(deltas.get(row.obligation_id) || 0),carrying_invoice_id:row.original_invoice_id});
      }
   }
   const statementCreditCents=opening.statementCreditCents+credits.filter(c=>c.kind==='statement_credit' && !c.source_key.startsWith('legacy-credit/')).reduce((n,c)=>n+c.availableCents,0);
   const billedCents=obligations.reduce((n,o)=>n+o.openCents,0)-statementCreditCents;
   return {...cutoff,derived:false,obligations,credits,billedCents,reconstructed:true,legacy:{...opening,...scope,statementCreditCents}};
}
async function plan(trx,scope,options={},preloaded){
 const {accountId,customerId,entityId}=scope;
 const invoices=preloaded?.invoices ?? await trx('customer_invoices').where({account_id:accountId,customer_id:customerId}).select('*',createdAtExact(trx)).orderBy('customer_invoice_id');
 const paymentSources=preloaded?.paymentSources ?? await trx('customer_payments').where({account_id:accountId,customer_id:customerId}).select('*',createdAtExact(trx)).orderBy('payment_id');
 const retainerSources=preloaded?.retainerSources ?? await trx('customer_retainers_and_prepayments').where({account_id:accountId,customer_id:customerId}).whereNull('parent_retainer_id').orderBy('retainer_id');
 const writeOffSources=preloaded?.writeOffSources ?? await trx('customer_writeoffs').where({account_id:accountId,customer_id:customerId}).whereNotNull('customer_invoice_id').select('*',createdAtExact(trx)).orderBy('writeoff_id');
 // Reconstruction of existing debt never authorizes new money, so it never refuses:
 // the current balance is every newest-date chain's latest snapshot (the engine and
 // audit balance), and an orphan absorption marker only flags the client. Posting
 // keeps its own refusal (payment-logic getCurrentChainTargets).
 const cutoff=await require('./receipt-values').databaseCutoffs(trx,options);
 const historical=cutoff.asOf<today() || options.recordedThrough;
 const known=historical?knownBy(invoices,cutoff.recordedThrough):invoices;
 const visible=historical?known.filter(r=>day(r.invoice_date)<=cutoff.asOf):known;
 const payments=knownBy(paymentSources,cutoff.recordedThrough).filter(p=>day(p.payment_date)<=cutoff.asOf);
 const ledgerInconsistent=ledgerInconsistency(visible,known);
 const report=derive(visible,historical?historicalBalance(invoices,{...cutoff,payments:paymentSources,writeOffs:writeOffSources}):uncarried(newestChains(invoices),invoices).reduce((s,t)=>s+money(t.remaining),0),{...cutoff,payments});
 return {...report,accountId,customerId,entityId,paymentSources,writeOffSources,retainerSources,sourceHash:sha(JSON.stringify({invoices,paymentSources,retainerSources})),...(ledgerInconsistent?{ledgerInconsistent}:{})};
}
async function ensure(trx,scope){
 if(await trx('ar_derivations').where({account_id:scope.accountId,customer_id:scope.customerId,billing_entity_id:scope.entityId}).first())return;
 const manifest=await plan(trx,scope),base={account_id:scope.accountId,customer_id:scope.customerId,billing_entity_id:scope.entityId};
 await trx('ar_derivations').insert({...base,manifest,manifest_sha256:sha(JSON.stringify(manifest)),as_of:manifest.asOf});
 for(const [i,o] of manifest.obligations.entries())await trx('ar_obligations').insert({...base,original_invoice_id:o.original_invoice_id,source_key:`legacy/${scope.customerId}/${scope.entityId}/${i}`,amount:(o.openCents/100).toFixed(2),gross_charges:(o.faceCents/100).toFixed(2),price_adjustments:0,obligation_date:o.obligation_date,due_date:o.due_date,effective_date:o.obligation_date || manifest.asOf,source_kind:o.source_kind,derivation_label:o.derivation_label});
 if(manifest.statementCreditCents)await trx('client_credit_lots').insert({...base,amount:(manifest.statementCreditCents/100).toFixed(2),kind:'statement_credit',source_key:`legacy-credit/${scope.customerId}/${scope.entityId}`,effective_date:manifest.asOf,derivation_label:'Reconstructed signed legacy opening; already included in billed balance'});
 for(const row of manifest.paymentSources.filter(p=>Number(p.payment_amount)<0 && !p.retainer_id && !['Retainer','Prepayment','Receipt application','Receipt credit'].includes(p.form_of_payment)))await trx('payment_receipts').insert({...base,amount:(-Number(row.payment_amount)).toFixed(2),receipt_date:day(row.payment_date),method:legacyReceiptMethod(row.form_of_payment),reference:row.payment_reference_number,source_kind:'legacy_derived',source_key:`legacy-payment/${row.payment_id}`,created_by:row.created_by_user_id,reason:'Reconstructed one receipt per existing standalone payment; opening already includes its effect'}).onConflict(['account_id','source_key']).ignore();
 // A transfer creates a new root for the destination business, but represents
 // the same money already received by the source business.
 for(const row of manifest.retainerSources.filter(r=>Number(r.starting_amount)<0 && String(r.form_of_payment || '').trim().toLowerCase()!=='transfer'))await trx('payment_receipts').insert({...base,amount:(-Number(row.starting_amount)).toFixed(2),receipt_date:today(row.created_at),method:'other',source_kind:'legacy_retainer',source_key:`legacy-retainer/${row.retainer_id}`,created_by:row.created_by_user_id,reason:'Reconstructed deposit represented by the existing retainer; no new spendable credit'}).onConflict(['account_id','source_key']).ignore();
}
const visibleAt=cutoff=>r=>day(r.invoice_date)<=cutoff.asOf && at(r)<=instant(cutoff.recordedThrough);
// ledgerInconsistency for clients AR reads from the subledger, from every parent plus the
// snapshots of each client's newest-date chains at the cutoff (read in the entity's scope).
async function subledgerInconsistencies(trx,accountId,customerIds,cutoff){
 if(!customerIds.length)return {};
 const columns=['customer_id','customer_invoice_id','parent_invoice_id','invoice_number','invoice_date','notes','remaining_balance_on_invoice','created_at',createdAtExact(trx)];
 const parents=await trx('customer_invoices').where({account_id:accountId}).whereIn('customer_id',customerIds).andWhere(q=>q.whereNull('parent_invoice_id').orWhereColumn('parent_invoice_id','customer_invoice_id')).select(columns).orderBy('customer_invoice_id');
 const roots=customerIds.flatMap(id=>newestChains(parents.filter(p=>p.customer_id===id).filter(visibleAt(cutoff))).map(t=>t.parent.customer_invoice_id));
 const snapshots=roots.length?await trx('customer_invoices').where({account_id:accountId}).whereIn('parent_invoice_id',roots).select(columns).orderBy('customer_invoice_id'):[];
 const out={};
 for(const id of customerIds){
  const rows=[...parents,...snapshots.filter(r=>!isParent(r))].filter(r=>r.customer_id===id),found=ledgerInconsistency(rows.filter(visibleAt(cutoff)),knownBy(rows,cutoff.recordedThrough));
  if(found)out[id]=found;
 }
 return out;
}
module.exports={legacyReceiptMethod,recorded,instant,createdAtExact,derive,plan,ensure,historicalBalance,openingAt,openingKey,projectHistory,newestChains,ledgerInconsistency,subledgerInconsistencies};
