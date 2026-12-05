'use strict';
const model=require('../../../src/endpoints/analytics/reporting-model');
const empty=()=>{const d={options:model.options({year:2025,asOf:'2025-12-31',recordedThrough:'2026-09-26T12:00:00Z'}),policy:{legacy_before:'2026-01-01'},accountId:1};for(const name of ['work','trackers','invoices','issues','payments','writeoffs','retainers','retainerEvents','transfers','obligations','applications','receipts','creditLots','creditEvents','receiptEvents','memos','memoReversals','voids','rebills','refunds','occurrences','estimates','legacyScopes','attributions','customers','users','jobs','descriptions','jobTypes','entities'])d[name]=[];return d;};
describe('standardValueCents',()=>{
 for (const [name, minutes, rate, stored, expectedCents] of [
  ['7 minutes', 7, 75, 7.50, 1500],
  ['5 minutes', 5, 75, 0, 750],
  ['12 minutes', 12, 75, 15, 1500],
  ['missing duration', null, 75, 4.25, 425],
  ['missing rate', 7, null, 3.50, 350],
  ['zero duration', 0, 75, 5, 0],
  ['zero rate', 7, 0, 5, 0],
  ['fractional-cent line', 7, '75.0250', 7.50, 1501]
 ]) it(`values a legacy held tracker with ${name}`,()=>{
  const estimate={table_name:'timesheet_entries',duration_source:'tracker actual',
   actual_duration_minutes:minutes,billing_rate_snapshot:rate,standard_value_snapshot:stored};
  expect(model.standardValueCents({},estimate)).to.equal(expectedCents);
 });
 it('keeps the stored billed value for posted work with a tracker duration',()=>{
  const estimate={table_name:'customer_transactions',duration_source:'tracker actual',
   actual_duration_minutes:7,billing_rate_snapshot:75,standard_value_snapshot:75};
  expect(model.standardValueCents({},estimate)).to.equal(7500);
 });
});
describe('Receipt-heavy report cancellation',()=>{
 const {runRead,CancelledError}=require('../../../src/utils/readCancellation');
 const prepared=count=>{
  const d=model.prepare(empty());
  d.collectionEvents=Array.from({length:count},(_,i)=>({date:'2025-06-01',customer_id:1,billing_entity_id:1,invoice_id:i,kind:'receipt',cash:100+i,unattributed:i%2?50:0}));
  return d;
 };
 it('splits, filters and projects collection events in order with their amounts',async()=>{
  const d=prepared(300);
  const events=(await model.readReport(d)).events;
  expect(events).to.have.length(450);
  expect(events.slice(0,3).map(e=>[e.invoice_id,e.amount])).to.deep.equal([[0,1],[1,0.51],[null,0.5]]);
  expect(events).to.deep.equal(model.report(d).events);
 });
 it('lets a scheduled abort interrupt the read with a cancellation error',async()=>{
  const controller=new AbortController();
  setTimeout(()=>controller.abort(),0);
  const error=await runRead(controller.signal,()=>model.readReport(prepared(50000))).catch(e=>e);
  expect(error).to.be.instanceOf(CancelledError);
 });
});
describe('Billing performance collection realization',()=>{
 const base={customer_id:1,billing_entity_id:1};
 const jan='2025-01-15',feb='2025-02-15',mar='2025-03-01';
 function fixture(){
  const d=empty();
  d.options={...d.options,start:'2025-02-01',end:'2025-02-28',asOf:'2025-02-28'};
  d.invoices=[[1,jan,20,0],[2,feb,100,20]].map(([invoiceId,date,charges,opening])=>({...base,
   customer_invoice_id:invoiceId,invoice_date:date,created_at:date,invoice_file_location:'issued.pdf',
   total_charges:charges,beginning_balance:opening}));
  d.invoices.push({...d.invoices[1],customer_invoice_id:3,parent_invoice_id:2});
  d.obligations=[1,2].map(n=>({...base,obligation_id:n,original_invoice_id:n,source_kind:'issued_charges'}));
  return d;
 }
 const check=(id,amount)=>({...base,payment_id:id,customer_invoice_id:3,payment_amount:-amount,payment_date:feb,form_of_payment:'Check'});
 const application=(id,obligation,amount,fields)=>({...base,application_id:id,obligation_id:obligation,
  carrying_invoice_id:2,amount,direction:1,effective_date:feb,...fields});
 const report=d=>model.report(model.prepare(d));
 for(const amounts of [[120],[60,60]])it(`discloses the carried $20 when ${amounts.join(' + ')} pays $100 of new charges`,()=>{
  const d=fixture();
  d.payments=amounts.map((amount,i)=>check(i+1,amount));
  const r=report(d);
  expect(r.totals).to.include({gross_cash_received:120,collected:120,cohort_collected:100,
   applied_receipts:100,collectible_charges:100,collection_realization_pct:100,unattributed:20});
  expect(r.cohorts[0].collected).to.equal(100);
  expect(r.events.filter(e=>e.invoice_id===null).map(e=>e.amount)).to.deep.equal([20]);
 });
 it('uses the recorded $20 January and $100 February split on a single $120 check',()=>{
  const d=fixture();
  d.payments=[check(1,120)];
  d.applications=[application(1,1,20,{compatibility_payment_id:1}),application(2,2,100,{compatibility_payment_id:1})];
  const prepared=model.prepare(d);
  expect(model.report(prepared).totals).to.include({applied_receipts:100,collectible_charges:100,
   collection_realization_pct:100,unattributed:0,gross_cash_received:120,collected:120});
  expect(model.summarize(prepared,{start:jan,end:jan})).to.include({applied_receipts:20,collection_realization_pct:100});
 });
 it('honors a partial exact reduction documented in the legacy opening',()=>{
  const d=fixture();
  d.payments=[{...check(1,30),customer_invoice_id:1}];
  d.derivations=[{exact_reductions:[{paymentId:1,invoiceId:1,amountCents:2000}]}];
  d.options.start=jan;
  expect(report(d).totals).to.include({gross_cash_received:30,collected:30,applied_receipts:20,unattributed:10});
 });
 it('uses the $100 January payoff before a February bounce and $20 replacement reduce the March opening',()=>{
  const d=empty(),paid='2025-01-31',replaced='2025-02-28';
  d.options={...d.options,start:'2025-01-01',end:paid,asOf:paid};
  const invoice={...base,customer_invoice_id:1,invoice_date:jan,created_at:jan,invoice_file_location:'issued.pdf',
   beginning_balance:0,total_charges:100,total_amount_due:100,remaining_balance_on_invoice:100};
  d.invoices=[invoice,...[[2,paid,0],[3,feb,100],[4,replaced,80]].map(([id,date,balance])=>({
   ...invoice,customer_invoice_id:id,parent_invoice_id:1,created_at:date,remaining_balance_on_invoice:balance}))];
  d.payments=[[1,2,100,paid],[2,3,-100,feb],[3,4,20,replaced]].map(([id,invoiceId,amount,date])=>({
   ...check(id,amount),customer_invoice_id:invoiceId,payment_date:date,created_at:date}));
  d.payments[1].note='[reversal of payment #1] NSF';
  d.derivations=[{as_of:mar,exact_reductions:[{paymentId:1,invoiceId:1,amountCents:2000}],
   manifest:{sources:d.invoices,paymentSources:d.payments}}];
  expect(report(d).totals).to.include({collected:100,applied_receipts:100,unattributed:0});
 });
 it('reverses a $30 pending check on the obligations reopened by the February NSF',()=>{
  const d=fixture(),dec='2024-12-15';
  d.options.start=dec;
  const opening={...d.invoices[0],customer_invoice_id:4,invoice_date:dec,created_at:dec,total_charges:10};
  d.invoices.push(opening);
  d.invoices[0].beginning_balance=10;
  d.invoices[1].beginning_balance=0;
  d.obligations.push({...base,obligation_id:4,original_invoice_id:4,source_kind:'legacy_reconstructed'});
  const pending={...check(1,30),customer_invoice_id:null,payment_date:'2025-01-02'};
  d.derivations=[{as_of:'2025-01-03',exact_reductions:[],manifest:{sources:[opening],paymentSources:[pending]}}];
  d.issues=[{invoice_id:1,issued_at:jan,payload:{payments:{allPaymentRecords:[pending]}}}];
  d.payments=[{...pending,customer_invoice_id:1},{...check(2,-30),note:'[reversal of payment #1] NSF'}];
  for(const [appId,invoiceId,amount] of [[1,4,10],[2,1,20]]){
   d.applications.push(application(appId,invoiceId,amount,{source_kind:'legacy_pending_payment',
    source_key:`issue-pending/1/${invoiceId}`,effective_date:jan,carrying_invoice_id:1}));
   d.obligations.push({...base,obligation_id:4+appId,original_invoice_id:invoiceId,amount,effective_date:feb,
    source_kind:'legacy_reconstructed',source_key:`legacy-payment-reversal/2/legacy_reconstructed/${appId}`});
  }
  const before=structuredClone(d);
  before.options.end=before.options.asOf='2025-01-31';
  expect(report(before).totals).to.include({collected:30,applied_receipts:30,cash_reversed:0});
  const r=report(d);
  expect(r.totals).to.include({gross_cash_received:30,cash_reversed:30,collected:0,applied_receipts:0,unattributed:0});
  expect(r.events.filter(e=>e.amount<0).map(e=>[e.invoice_id,e.amount])).to.have.deep.members([[4,-10],[1,-20]]);
  expect(r.cohorts.map(c=>c.collected)).to.deep.equal([0,0,0]);
 });
 function pendingSurplus(payments, applied, surplus){
  const d=fixture();
  d.options.start=jan;
  d.invoices[0].total_charges=applied;
  d.invoices[1].beginning_balance=-surplus;
  const pending=payments.map(p=>({...p,customer_invoice_id:null,payment_date:jan,created_at:jan}));
  d.issues=[{invoice_id:1,issued_at:jan,payload:{payments:{allPaymentRecords:pending}}}];
  d.payments=pending.map(p=>({...p,customer_invoice_id:1}));
  if(applied)d.applications.push(application(1,1,applied,{source_kind:'legacy_pending_payment',
   source_key:'issue-pending/1/1',effective_date:jan,carrying_invoice_id:1}));
  d.creditLots=[{...base,credit_id:7,source_key:'issue-pending-credit/1',kind:'statement_credit',
   amount:surplus,effective_date:jan}];
  return d;
 }
 function creditApplication(d,id,amount,fields={}){
  const app=application(id,2,amount,{credit_id:7,source_kind:'statement_credit',...fields});
  d.applications.push(app);
  d.creditEvents.push({...base,event_id:id,credit_id:app.credit_id,application_id:id,amount,
   direction:-app.direction,effective_date:app.effective_date});
 }
 it('collects the $100 pending check as $50 at issue and $50 on the later credit use',()=>{
  const d=pendingSurplus([check(1,100)],50,50);
  creditApplication(d,2,50);
  const r=report(d);
  expect(r.totals).to.include({gross_cash_received:100,collected:100,noncash_applications:0,statement_credit:0});
  expect(r.cohorts.map(c=>c.collected)).to.deep.equal([50,50]);
 });
 for(const membership of ['frozen payments','invoice stamp'])it(`holds a wholly excess $100 check until its credit is used (${membership})`,()=>{
  const d=pendingSurplus([check(1,100)],0,100);
  if(membership==='invoice stamp')delete d.issues[0].payload.payments;
  expect(report(structuredClone(d)).totals).to.include({gross_cash_received:100,collected:0,
   noncash_applications:0,statement_credit:100});
  creditApplication(d,1,100);
  expect(report(d).totals).to.include({gross_cash_received:100,collected:100,noncash_applications:0,statement_credit:0});
 });
 it('carries only the surplus payment slice through a partial credit use and its reversal',()=>{
  const draw={...check(2,100),retainer_id:7,form_of_payment:'Retainer'};
  const d=pendingSurplus([draw,check(1,50)],50,100);
  d.options.start='2025-01-01';
  d.retainers=[{...base,retainer_id:7,starting_amount:-40,form_of_payment:'Check',created_at:'2025-01-01'}];
  d.retainerEvents=[{...base,event_id:1,root_retainer_id:7,kind:'adjustment',amount:60,
   balance_delta:-60,event_date:'2025-01-02',created_at:'2025-01-02'}];
  creditApplication(d,2,25);
  creditApplication(d,3,25,{source_kind:'reversal',reversal_of:2,direction:-1});
  creditApplication(d,4,50);
  const r=report(d);
  expect(r.cohorts.map(c=>c.collected)).to.deep.equal([50,20]);
  expect(r.totals).to.include({gross_cash_received:90,collected:70,retainer_use:50,
   noncash_applications:30,statement_credit:50});
  expect(r.totals.reconciliation).to.include({statement_credit_movement:50,statement_credit_noncash_movement:30,
   unapplied_cash:0,unused_retainer_cash_movement:0,difference:0});
 });
 it('keeps the other payment’s funding when an NSF reverses only part of a credit use',()=>{
  const draw={...check(2,50),retainer_id:7,form_of_payment:'Retainer'};
  const d=pendingSurplus([check(1,100),draw],50,100);
  d.retainerEvents=[{...base,event_id:1,root_retainer_id:7,kind:'adjustment',amount:50,
   balance_delta:-50,event_date:jan,created_at:jan}];
  d.retainers=[{...base,retainer_id:7,starting_amount:0,created_at:'2025-01-01'}];
  creditApplication(d,2,100);
  d.payments.push({...check(3,-100),note:'[reversal of payment #1] NSF',payment_date:mar});
  d.obligations.push({...base,obligation_id:3,original_invoice_id:1,amount:50,effective_date:mar,
   source_kind:'legacy_reconstructed',source_key:'legacy-payment-reversal/3/legacy_reconstructed/1'});
  creditApplication(d,3,100,{direction:-1,reversal_of:2,source_kind:'reversal',effective_date:mar});
  creditApplication(d,4,50,{source_key:'retain-use/3',effective_date:mar});
  d.creditEvents.push({...base,event_id:5,credit_id:7,amount:50,direction:-1,effective_date:mar,
   kind:'legacy_pending_reversal',reason:'Reversal of legacy pending payment #1'});
  d.options.end=d.options.asOf=mar;
  expect(report(structuredClone(d)).totals).to.include({gross_cash_received:100,cash_reversed:100,
   collected:0,noncash_applications:50,retainer_use:50,statement_credit:0});

  // Deleting the NSF cancels its reopened debt and restores the released credit use.
  d.payments.pop();
  d.applications.push(application(5,3,50,{source_kind:'legacy_reversal_cancellation',effective_date:mar}));
  d.creditEvents.push({...base,event_id:6,credit_id:7,amount:50,direction:1,effective_date:mar,
   kind:'legacy_pending_reversal_cancel',reason:'Cancel reversal of legacy pending payment #1 after deleting NSF #3'});
  creditApplication(d,7,50,{source_key:'restore-use/3',effective_date:mar});
  expect(report(d).totals).to.include({gross_cash_received:100,cash_reversed:0,
   collected:100,noncash_applications:50,retainer_use:50,statement_credit:0});
 });
 it('moves a standing $50 use to retainer funding on the day the $50 check bounces',()=>{
  const draw={...check(2,50),retainer_id:7,form_of_payment:'Retainer'};
  const d=pendingSurplus([check(1,50),draw],0,100);
  d.retainers=[{...base,retainer_id:7,starting_amount:0,created_at:'2025-01-01'}];
  d.retainerEvents=[{...base,event_id:1,root_retainer_id:7,kind:'adjustment',amount:50,
   balance_delta:-50,event_date:'2025-01-02',created_at:'2025-01-02'}];
  creditApplication(d,1,50);
  d.payments.push({...check(3,-50),note:'[reversal of payment #1] NSF',payment_date:mar});
  d.creditEvents.push({...base,event_id:2,credit_id:7,amount:50,direction:-1,effective_date:mar,
   kind:'legacy_pending_reversal',reason:'Reversal of legacy pending payment #1'});
  expect(report(structuredClone(d)).totals).to.include({gross_cash_received:50,collected:25,
   cohort_collected:25,retainer_use:25,noncash_applications:25,statement_credit:50});
  d.options.end=d.options.asOf=mar;
  const after=report(structuredClone(d));
  expect(after.totals).to.include({cash_reversed:50,collected:0,cohort_collected:0,
   retainer_use:50,noncash_applications:50,statement_credit:0});
  expect(after.totals.reconciliation).to.include({statement_credit_noncash_movement:0,unapplied_cash:0,difference:0});
  expect(after.events).to.deep.include({date:mar,invoice_id:2,billing_entity_id:1,
   kind:'pending credit funding adjustment',amount:-25});
  const cancelled=structuredClone(d);
  cancelled.payments.pop();
  cancelled.creditEvents.push({...base,event_id:3,credit_id:7,amount:50,direction:1,effective_date:mar,
   kind:'legacy_pending_reversal_cancel',reversal_of:2,reason:'Cancel reversal of legacy pending payment #1 after deleting NSF #3'});
  expect(report(cancelled).totals).to.include({cash_reversed:0,collected:25,cohort_collected:25,
   retainer_use:25,noncash_applications:25,statement_credit:50});
  const reversed='2025-03-02';
  creditApplication(d,3,50,{direction:-1,reversal_of:1,source_kind:'reversal',effective_date:reversed});
  d.options.end=d.options.asOf=reversed;
  expect(report(d).totals).to.include({collected:0,cohort_collected:0,retainer_use:0,
   noncash_applications:0,statement_credit:50});
 });
 it('excludes every collection measure for an internal customer using pending credit',()=>{
  const draw={...check(2,50),retainer_id:7,form_of_payment:'Retainer'};
  const d=pendingSurplus([check(1,50),draw],0,100);
  // Keep the issuing document visible so its surplus is processed, while the
  // application on the unresolved obligation belongs to the excluded customer.
  d.options.excludeIds=[2];
  d.options.end=d.options.asOf=mar;
  d.obligations[1].source_kind='legacy_unresolved';
  creditApplication(d,1,50,{customer_id:2});
  d.creditEvents.push({...base,event_id:2,credit_id:7,amount:50,direction:-1,effective_date:mar,
   kind:'legacy_pending_reversal',reason:'Reversal of legacy pending payment #1'});
  const prepared=model.prepare(d);
  expect(model.summarize(prepared,{customerId:2})).to.deep.equal(report(empty()).totals);
  expect(model.report(prepared).totals).to.include({collected:0,cohort_collected:0,
   retainer_use:0,noncash_applications:0,unattributed:0});
 });
 it('flags a withdrawal with no matching payment slice and pro-rates the remaining credit',()=>{
  const draw={...check(2,80),retainer_id:7,form_of_payment:'Retainer'};
  const d=pendingSurplus([check(1,20),draw],0,100);
  d.creditEvents.push({...base,event_id:3,credit_id:7,amount:50,direction:-1,effective_date:feb,
   kind:'legacy_pending_reversal',reason:'Reversal of legacy pending payment #99'});
  creditApplication(d,4,50,{effective_date:mar});
  d.options.end=d.options.asOf=mar;
  const r=report(d);
  expect(r.totals).to.include({collected:10,retainer_use:40,noncash_applications:40,statement_credit:0});
  expect(r.events).to.deep.include({date:feb,invoice_id:1,billing_entity_id:1,
   kind:'Unresolved funding for pending credit withdrawal #3 (pro-rated)',amount:0});
 });
 it('withdraws a bounced check from surplus after a void and rebill releases its at-issue application',()=>{
  const draw={...check(3,80),retainer_id:7,form_of_payment:'Retainer'};
  const d=pendingSurplus([check(1,50),check(2,20),draw],50,100);
  d.voids=[{...base,void_id:1,original_invoice_id:1,amount:50,effective_date:feb}];
  d.rebills=[{...base,original_invoice_id:1,replacement_invoice_id:2}];
  d.applications.push(application(2,1,50,{direction:-1,reversal_of:1,source_kind:'reversal'}));
  d.creditLots.push({...base,credit_id:8,kind:'statement_credit',amount:50,effective_date:feb,
   source_key:'rebill/1/application/1'});
  creditApplication(d,3,50);
  d.payments.push({...check(4,-50),note:'[reversal of payment #1] NSF',payment_date:mar});
  d.creditEvents.push({...base,event_id:4,credit_id:7,amount:50,direction:-1,effective_date:mar,
   kind:'legacy_pending_reversal',reason:'Reversal of legacy pending payment #1'});
  const beforeBounce=report(structuredClone(d));
  expect(beforeBounce.totals).to.include({collected:10,retainer_use:40,noncash_applications:40});
  expect(beforeBounce.totals.reconciliation.difference).to.equal(0);
  d.options.end=d.options.asOf=mar;
  const r=report(structuredClone(d));
  expect(r.totals).to.include({collected:20,cash_reversed:50,retainer_use:30,
   noncash_applications:30,statement_credit:50});
  expect(r.totals.reconciliation.difference).to.equal(0);
  expect(r.events).to.deep.include({date:mar,invoice_id:2,billing_entity_id:1,
   kind:'pending credit funding adjustment',amount:10});
  const spent='2025-03-02';
  creditApplication(d,6,50,{credit_id:8,effective_date:spent});
  d.options.end=d.options.asOf=spent;
  const totals=report(structuredClone(d)).totals;
  expect(totals).to.include({collected:20,retainer_use:80,noncash_applications:80,statement_credit:0});
  expect(totals.reconciliation.difference).to.equal(0);
  expect(totals.collected).to.equal(totals.gross_cash_received-totals.cash_reversed);

  const usedBeforeBounce=structuredClone(d);
  usedBeforeBounce.applications.at(-1).effective_date=feb;
  usedBeforeBounce.creditEvents.at(-1).effective_date=feb;
  const prepared=model.prepare(usedBeforeBounce);
  expect(model.summarize(prepared,{end:feb})).to.include({collected:60,retainer_use:40});
  expect(model.report(prepared).totals).to.include({collected:20,retainer_use:80});
  creditApplication(d,7,50,{credit_id:8,direction:-1,reversal_of:6,source_kind:'reversal',effective_date:spent});
  expect(report(structuredClone(d)).totals).to.include({collected:20,retainer_use:30,statement_credit:50});
  d.payments.pop();
  d.creditEvents.push({...base,event_id:5,credit_id:7,amount:50,direction:1,effective_date:mar,
   kind:'legacy_pending_reversal_cancel',reversal_of:4,reason:'Cancel reversal of legacy pending payment #1 after deleting NSF #4'});
  expect(report(d).totals).to.include({collected:10,cash_reversed:0,retainer_use:40,
   noncash_applications:40,statement_credit:100});
 });
 it('assigns a $20 write-off to January and restores its collectible charges at reversal',()=>{
  const d=fixture();
  d.payments=[check(1,100)];
  d.writeoffs=[{...base,writeoff_id:7,customer_invoice_id:3,writeoff_date:feb,writeoff_amount:-20}];
  d.applications=[application(1,2,100,{compatibility_payment_id:1}),
   application(2,1,20,{source_kind:'legacy_writeoff',compatibility_writeoff_id:7}),
   application(3,1,20,{source_kind:'reversal',direction:-1,reversal_of:2,effective_date:mar})];
  const after=structuredClone(d);
  const prepared=model.prepare(d);
  expect(model.report(prepared).totals).to.include({writeoffs:20,cohort_writeoffs:0,applied_receipts:100,
   collectible_charges:100,collection_realization_pct:100});
  expect(model.summarize(prepared,{start:jan,end:jan})).to.include({cohort_writeoffs:20,
   collectible_charges:0,collection_realization_pct:null});
  after.options={...after.options,start:jan,end:jan,asOf:mar};
  expect(report(after).totals).to.include({cohort_writeoffs:0,collectible_charges:20,collection_realization_pct:0});
 });
 it('discloses receipts and write-offs on unresolved debt even when it names an issued invoice',()=>{
  const d=fixture();
  d.obligations.push({...base,obligation_id:3,original_invoice_id:2,source_kind:'legacy_unresolved'});
  d.payments=[check(1,30)];
  d.applications=[application(1,2,10,{compatibility_payment_id:1}),application(2,3,20,{compatibility_payment_id:1}),
   application(3,3,5,{source_kind:'legacy_writeoff',compatibility_writeoff_id:7})];
  d.writeoffs=[{...base,writeoff_id:7,customer_invoice_id:3,writeoff_date:feb,writeoff_amount:-5}];
  const r=report(d);
  expect(r.totals).to.include({gross_cash_received:30,collected:30,writeoffs:5,cohort_writeoffs:0,
   applied_receipts:10,collectible_charges:100,collection_realization_pct:10,unattributed:20,unattributed_writeoffs:5});
  expect(r.events.find(e=>e.amount===20)).to.include({invoice_id:null,kind:'receipt on unresolved legacy obligation'});
 });
 it('counts a bounced $20 check and its two signed reversals once',()=>{
  const d=fixture();
  d.payments=[check(1,20),{...check(2,-20),note:'[reversal of payment #1] NSF',payment_date:mar}];
  d.applications=[application(1,1,5,{compatibility_payment_id:1}),application(2,2,15,{compatibility_payment_id:1})];
  for(const a of [...d.applications])d.applications.push({...a,application_id:a.application_id+2,direction:-1,
   source_kind:'reversal',reversal_of:a.application_id,compatibility_payment_id:null,effective_date:mar,reason:'Legacy payment reversal #2'});
  const before=structuredClone(d);
  expect(report(before).totals).to.include({collected:20,applied_receipts:15,cash_reversed:0});
  d.options={...d.options,start:jan,end:mar,asOf:mar};
  expect(report(d).totals).to.include({gross_cash_received:20,cash_reversed:20,collected:0,applied_receipts:0,
   collectible_charges:120,collection_realization_pct:0,unattributed:0});
 });
 it('keeps the percentage uncapped when a later memo reduces collectible charges',()=>{
  const d=fixture();
  d.payments=[check(1,100)];
  d.applications=[application(1,2,100,{compatibility_payment_id:1})];
  d.memos=[{...base,memo_id:1,original_invoice_id:2,amount:20,effective_date:mar}];
  d.options.asOf=mar;
  expect(report(d).totals).to.include({applied_receipts:100,collectible_charges:80,collection_realization_pct:125});
 });
});
describe('Billing performance cash reconciliation',()=>{
 const scope={customer_id:1,billing_entity_id:1};
 const jan='2025-01-15',feb='2025-02-15',mar='2025-03-15';
 const business=id=>({billing_entity_id:id,name:`Business ${id}`});
 const payment=(id,amount,date,extra={})=>({...scope,payment_id:id,payment_amount:-amount,payment_date:date,
  created_at:date,form_of_payment:'Check',...extra});
 const deposit=(id,amount,date,extra={})=>({...scope,retainer_id:id,starting_amount:-amount,created_at:date,
  form_of_payment:'Check',...extra});
 const invoice=(id,date,extra={})=>({...scope,customer_invoice_id:id,invoice_date:date,created_at:date,
  invoice_file_location:'issued.pdf',total_charges:300000,...extra});
 it('closes $288,003 gross less a $150 reversal with $287,803 collected and a $50 unused retainer',async()=>{
  const d=empty();
  d.entities=[business(1),business(2)];
  d.invoices=[invoice(1,jan)];
  const linked={customer_invoice_id:1};
  d.payments=[payment(1,287803,jan,linked),payment(2,150,jan,linked),
   payment(3,-150,feb,{...linked,note:'[reversal of payment #2] NSF'})];
  d.retainers=[deposit(1,50,jan,{billing_entity_id:2})];
  const report=model.report(model.prepare(d));
  expect(report.totals).to.include({unused_retainer_cash:50,unapplied_cash:0,noncash_applications:0,held_receipt_credit:0});
  expect(report.totals.reconciliation).to.include({gross_cash_received:288003,cash_reversed:150,cash_returned:0,
   collected:287803,unused_retainer_cash_movement:50,difference:0});
  expect(report.byEntity.map(r=>[r.unused_retainer_cash,r.reconciliation.difference])).to.deep.equal([[0,0],[50,0]]);
  const {performanceCsv,performancePdf}=require('../../../src/endpoints/analytics/reporting-export');
  expect(performanceCsv(report)).to.include('Change in unused cash-funded retainers,50,0,50')
   .and.to.include('Cash reconciliation difference (expected zero),0,0,0');
  expect((await performancePdf(report)).subarray(0,4).toString()).to.equal('%PDF');
 });
 it('uses signed period movements for old payments and held credit and an as-of balance for unused retainers',()=>{
  const d=empty();
  d.options.start='2025-02-01';d.options.end='2025-02-28';d.options.asOf=mar;
  d.payments=[payment(1,30,jan),payment(2,12,feb)];
  d.applications=[{...scope,application_id:1,compatibility_payment_id:1,amount:20,direction:1,effective_date:feb},
   {...scope,application_id:2,credit_id:1,amount:6,direction:1,effective_date:feb}];
  d.receipts=[{...scope,receipt_id:1,source_kind:'manual',amount:10,receipt_date:jan}];
  d.creditLots=[{...scope,credit_id:1,origin_receipt_id:1,kind:'held_receipt',amount:10,effective_date:jan}];
  d.creditEvents=[{...scope,credit_id:1,amount:6,direction:-1,kind:'application',effective_date:feb}];
  d.retainers=[deposit(1,50,jan),deposit(2,15,mar),deposit(3,200,'2025-04-01')];
  const data=model.prepare(d), totals=model.summarize(data);
  expect(totals).to.include({unused_retainer_cash:65,unapplied_cash:-8,held_receipt_credit:4});
  expect(totals.reconciliation).to.include({unused_retainer_cash_movement:0,held_receipt_credit_movement:-6,
   gross_cash_received:12,collected:26,difference:0});
  expect(model.summarize(data,{start:jan,end:jan,asOf:jan}).reconciliation)
   .to.include({unapplied_cash:30,held_receipt_credit_movement:10,unused_retainer_cash_movement:50,difference:0});
 });
 it('reconciles a retainer draw when another business collects the payment',()=>{
  const d=empty(),target={billing_entity_id:2};
  d.entities=[business(1),business(2)];
  d.retainers=[deposit(1,100,jan)];
  d.invoices=[invoice(1,feb,target)];
  d.payments=[payment(1,60,feb,{...target,customer_invoice_id:1,retainer_id:1,form_of_payment:'Retainer'})];
  const r=model.report(model.prepare(d));
  expect(r.totals.reconciliation).to.include({gross_cash_received:100,collected:60,
   unused_retainer_cash_movement:40,unapplied_cash:0,net_transfers_out:0,difference:0});
  expect(r.byEntity[0].reconciliation).to.include({gross_cash_received:100,collected:0,
   unused_retainer_cash_movement:40,unapplied_cash:0,net_transfers_out:60,difference:0});
  expect(r.byEntity[1].reconciliation).to.include({gross_cash_received:0,collected:60,
   unused_retainer_cash_movement:0,unapplied_cash:0,net_transfers_out:-60,difference:0});
 });
 it('preserves mixed FIFO funding through a restored draw, a cross-business transfer and a refund',()=>{
  const d=empty(),target={billing_entity_id:2};
  d.options.start='2025-03-01';
  d.entities=[business(1),business(2)];
  d.retainers=[deposit(1,100,jan),deposit(2,50,mar,{...target,form_of_payment:'Transfer'}),
   deposit(3,0,feb,{parent_retainer_id:1})];
  d.retainerEvents=[{...scope,event_id:1,root_retainer_id:1,kind:'adjustment',amount:50,balance_delta:-50,event_date:feb,created_at:feb},
   {...scope,event_id:2,root_retainer_id:1,kind:'refund',amount:25,balance_delta:25,event_date:'2025-03-17',created_at:'2025-03-17'}];
  d.transfers=[{transfer_id:1,source_retainer_id:3,destination_retainer_id:2,amount:50,created_at:mar}];
  d.invoices=[invoice(1,jan),invoice(2,jan,target)];
  const draw={retainer_id:3,customer_invoice_id:1,form_of_payment:'Retainer'};
  d.payments=[payment(1,150,'2025-02-16',draw),payment(2,-150,'2025-02-17',{...draw,note:'[reversal of payment #1]'}),
   payment(3,50,'2025-03-16',{...target,customer_invoice_id:2,retainer_id:2,form_of_payment:'Retainer'})];
  const report=model.report(model.prepare(d));
  expect(report.totals).to.include({unused_retainer_cash:50,collected:33.33,cash_returned:25,unapplied_cash:0});
  expect(report.totals.reconciliation).to.include({unused_retainer_cash_movement:-50,retainer_noncash_refunds:8.33,net_transfers_out:0,difference:0});
  expect(report.byEntity.map(r=>[r.unused_retainer_cash,r.reconciliation.net_transfers_out,r.reconciliation.difference]))
   .to.deep.equal([[50,33.33,0],[0,-33.33,0]]);
 });
 it('exposes an application with a missing receipt as a difference',()=>{
  const d=empty();
  d.receipts=[{...scope,receipt_id:1,source_kind:'manual',amount:20,receipt_date:jan}];
  d.applications=[{...scope,application_id:1,receipt_id:1,amount:12,direction:1,effective_date:jan},
   {...scope,application_id:2,receipt_id:99,amount:5,direction:1,effective_date:jan}];
  expect(model.summarize(model.prepare(d)).reconciliation).to.include({collected:17,unapplied_cash:8,difference:-5});
 });
 it('separates a held receipt transfer from a refund of noncash statement credit',()=>{
  const d=empty(),target={...scope,billing_entity_id:2};
  d.options.start='2025-02-01';
  d.entities=[business(1),business(2)];
  d.receipts=[{...scope,receipt_id:1,source_kind:'manual',amount:40,receipt_date:jan}];
  d.creditLots=[{...scope,credit_id:1,origin_receipt_id:1,kind:'held_receipt',amount:40,effective_date:jan},
   {...target,credit_id:2,origin_receipt_id:1,kind:'held_receipt',source_key:'transfer/abc',amount:30,effective_date:feb},
   {...scope,credit_id:3,kind:'statement_credit',source_key:'memo/1',amount:20,effective_date:feb}];
  d.creditEvents=[{credit_id:1,event_id:1,kind:'transfer',direction:-1,amount:30,effective_date:feb},
   {credit_id:2,event_id:2,kind:'application',direction:-1,amount:15,effective_date:feb},
   {credit_id:3,event_id:3,kind:'refund',direction:-1,amount:10,effective_date:feb}];
  d.applications=[{...target,application_id:1,credit_id:2,amount:15,direction:1,effective_date:feb}];
  d.refunds=[{...scope,amount:10,effective_date:feb}];
  const r=model.report(model.prepare(d));
  expect(r.byEntity[0].reconciliation).to.include({cash_returned:10,statement_credit_movement:10,
   statement_credit_noncash_movement:20,held_receipt_credit_movement:-30,net_transfers_out:30,difference:0});
  expect(r.byEntity[1].reconciliation).to.include({collected:15,held_receipt_credit_movement:15,net_transfers_out:-30,difference:0});
  expect(r.totals.reconciliation).to.include({unapplied_cash:0,net_transfers_out:0,difference:0});
 });
});
describe('H5 reporting identities and attribution',()=>{
 it('counts a bounced manual receipt once, including applications of held credit',()=>{
  const d=empty(),base={customer_id:1,billing_entity_id:2},date='2025-03-10';
  d.receipts=[{...base,receipt_id:3,receipt_date:date,source_kind:'manual',amount:100}];
  d.receiptEvents=[{...base,receipt_id:3,event_id:1,effective_date:date,kind:'reversed'}];
  d.creditLots=[{...base,credit_id:4,origin_receipt_id:3,kind:'held_receipt',amount:60}];
  for(const [appId,funding,amount] of [[1,{receipt_id:3},40],[3,{credit_id:4},60]]){
   d.applications.push({...base,...funding,application_id:appId,compatibility_payment_id:appId,direction:1,amount,effective_date:date},
    {...base,...funding,application_id:appId+1,reversal_of:appId,compatibility_payment_id:appId+1,direction:-1,amount,effective_date:date});
   d.payments.push({...base,payment_id:appId,payment_amount:-amount,payment_date:date,form_of_payment:'Check'},
    {...base,payment_id:appId+1,payment_amount:amount,payment_date:date,form_of_payment:'Reversal'});
  }
  d.payments.push({...base,payment_id:5,payment_amount:-12,payment_date:date,form_of_payment:'Check'});
  const report=model.report(model.prepare(d));
  expect(report.totals.gross_cash_received).to.equal(112);
  expect(report.totals.cash_reversed).to.equal(100);
 });
 it('reports stored posted value and rounded held value for the same tracker duration',()=>{
  const d=empty(), date='2025-04-01';
  d.work=[{transaction_id:1,transaction_type:'Time',transaction_date:date,quantity:1,unit_cost:75}];
  d.trackers=[{timesheet_entry_id:1,date,duration:7}];
  d.estimates=['customer_transactions','timesheet_entries'].map(table_name=>({
   table_name,record_id:1,duration_source:'tracker actual',actual_duration_minutes:7,billing_rate_snapshot:75,
   standard_value_snapshot:table_name==='customer_transactions'?75:7.50
  }));
  const totals=model.report(model.prepare(d)).totals;
  expect(totals.work_entered_value).to.equal(75);
  expect(totals.held_work_value).to.equal(15);
 });
 for(const rewind of [false,true])it('prices a legacy held estimate from the '+(rewind?'rewound':'current')+' tracker',async()=>{
  const tracker={timesheet_entry_id:1,entity:'Advisory',billing_entity_id:null,date:'2025-04-01',duration:7};
  const estimate={table_name:'timesheet_entries',record_id:1,actual_duration_minutes:7,billing_rate_snapshot:137.50};
  const db={isTransaction:true,raw:async(sql,bindings=[])=>{
   if(sql.includes(' AS cutoff'))return {rows:[{cutoff:'2026-09-26T12:00:00Z'}]};
   if(bindings[0]==='public.timesheet_entries')return {rows:[{row:rewind?{...tracker,entity:'Tax',is_processed:true}:tracker}]};
   if(bindings[0]==='public.legacy_work_cost_estimates')return {rows:[{row:estimate}]};
   if(sql.includes('audit_events') && bindings[1]==='timesheet_entries')return {rows:[{entity_id:'1',before_value:tracker}]};
   if(sql.includes('ds2_tracker_billing_increment')){
    expect(bindings).to.deep.equal([1,[1],[null],['Advisory']]);
    return {rows:[{id:1,increment_minutes:5}]};
   }
   return {rows:[]};
  }};
  const input={year:2025,asOf:'2025-12-31'};
  if(rewind)input.recordedThrough='2026-09-26T12:00:00Z';
  expect(model.report(await model.load(db,1,input)).totals.held_work_value).to.equal(22.92);
 });
 it('prefers the captured tracker value when a legacy estimate also exists',()=>{
  const d=empty();
  d.trackers=[{timesheet_entry_id:1,date:'2025-04-01',duration:12,standard_value_snapshot:0}];
  d.estimates=[{table_name:'timesheet_entries',record_id:1,actual_duration_minutes:7,billing_rate_snapshot:75,standard_value_snapshot:7.50}];
  expect(model.report(model.prepare(d)).totals.held_work_value).to.equal(0);
 });
 for(const created_at of ['2026-01-01T02:00:00.000','2026-01-01T02:00:00.000Z'])it(`includes an evening retainer on the Phoenix year-end date (${created_at})`,()=>{
  const d=empty(),base={account_id:1,customer_id:1,billing_entity_id:1,form_of_payment:'Cash'};
  d.retainers=[{...base,retainer_id:1,starting_amount:-100,created_at},{...base,retainer_id:2,starting_amount:-20,created_at:'2026-01-01T07:00:00Z'}];
  const prepared=model.prepare(d);expect(prepared.cashEvents.map(e=>e.date)).deep.eq(['2025-12-31','2026-01-01']);
  expect(model.report(prepared).totals.gross_cash_received).eq(100);
  expect(model.summarize(prepared,{year:2026,start:'2026-01-01',end:'2026-12-31',asOf:'2026-01-01'}).gross_cash_received).eq(20);
 });
 it('uses immutable historical worked-for attribution while retaining the default billed-by business',()=>{
  const d=empty();d.entities=[{billing_entity_id:1,name:'Tax'},{billing_entity_id:2,name:'Advisory'}];d.customers=[{customer_id:1,display_name:'Client'}];d.users=[{user_id:3,display_name:'Former staff',is_user_active:false,cost_rate:999}];
  d.invoices=[{customer_invoice_id:1,account_id:1,customer_id:1,billing_entity_id:1,invoice_date:'2025-05-01',invoice_file_location:'original.pdf',created_at:'2025-05-01',total_charges:180,total_write_offs:0}];
  d.work=[{transaction_id:1,account_id:1,customer_id:1,customer_invoice_id:1,logged_for_user_id:3,transaction_type:'Time',transaction_date:'2025-04-01',quantity:2,unit_cost:100,total_transaction:200,is_transaction_billable:true}];
  d.legacyScopes=[{table_name:'customer_transactions',record_id:1,billing_entity_id:1,reporting_entity_id:2,reporting_basis:'legacy attribution: tracker entity'}];
  d.estimates=[{table_name:'customer_transactions',record_id:1,actual_duration_minutes:120,duration_source:'tracker actual',cost_rate_snapshot:30,cost_rate_source:'estimated',standard_value_snapshot:200}];
  const before=JSON.stringify(d.work),p=model.prepare(d),all=model.report(p);expect(JSON.stringify(p.work[0].billing_entity_id)).to.equal('1');expect(all.totals).to.include({work_entered_value:200,net_billed:180,labor_cost:60,cost_status:'estimated',margin:120});expect(all.attribution[0]).to.include({worked_for:'Advisory',billed_by:'Tax',net_billed:180,attribution_basis:'legacy attribution: tracker entity'});
  expect(model.summarize(p,{entityId:2})).to.include({work_entered_value:200,net_billed:0});expect(model.summarize(p,{entityId:1})).to.include({work_entered_value:0,net_billed:180});expect(before).not.to.include('999');
 });
 it('does not guess a business for ambiguous legacy work',()=>{const d=empty();d.work=[{transaction_id:1,customer_id:1,transaction_type:'Time',transaction_date:'2025-04-01',quantity:1,unit_cost:100,total_transaction:100,is_transaction_billable:true}];d.legacyScopes=[{table_name:'customer_transactions',record_id:1,billing_entity_id:1,reporting_entity_id:null,reporting_basis:'unattributed legacy work'}];const r=model.report(model.prepare(d));expect(r.unattributed_legacy_work).to.deep.equal({value:100,hours:1});expect(r.work[0].worked_for).to.equal('Unattributed legacy work');});
 it('allocates cents exactly, including negative corrections and zero weights',()=>{expect(model.allocate(100,[1,1,1])).to.deep.equal([33,33,34]);expect(model.allocate(-100,[1,1,1])).to.deep.equal([-33,-33,-34]);expect(model.allocate(100,[0,0])).to.deep.equal([100,0]);});
 it('does not count balance-forward statements or draft invoice rows as another bill',()=>{const d=empty();d.invoices=[{customer_invoice_id:1,customer_id:1,billing_entity_id:1,created_at:'2025-01-01',invoice_date:'2025-01-01',invoice_file_location:'sent.pdf',total_charges:100,beginning_balance:900,total_amount_due:1000},{customer_invoice_id:2,customer_id:1,billing_entity_id:1,created_at:'2025-02-01',invoice_date:'2025-02-01',total_charges:500},{customer_invoice_id:3,parent_invoice_id:1,customer_id:1,billing_entity_id:1,created_at:'2025-03-01',invoice_date:'2025-03-01',invoice_file_location:'sent.pdf',total_charges:100}];expect(model.report(model.prepare(d)).totals).to.include({gross_billed:100,issued_statements:1});});
 it('keeps cash deposits, mixed retainer draws, reversals, transfers and refunds distinct',()=>{
  const d=empty(),base={account_id:1,customer_id:1,billing_entity_id:1};d.invoices=[{...base,customer_invoice_id:1,created_at:'2025-01-01',invoice_date:'2025-01-01',invoice_file_location:'sent.pdf',total_charges:200}];
  d.retainers=[{...base,retainer_id:1,starting_amount:-100,form_of_payment:'check',created_at:'2025-02-01'},{...base,retainer_id:2,starting_amount:-50,form_of_payment:'Transfer',created_at:'2025-04-01'}];
  d.retainerEvents=[{...base,event_id:1,root_retainer_id:1,kind:'adjustment',amount:50,balance_delta:-50,event_date:'2025-02-02',created_at:'2025-02-02'},{...base,event_id:2,root_retainer_id:1,kind:'refund',amount:25,balance_delta:25,event_date:'2025-05-01',created_at:'2025-05-01'}];
  d.payments=[{...base,payment_id:1,retainer_id:1,customer_invoice_id:1,payment_amount:-150,payment_date:'2025-03-01',created_at:'2025-03-01',form_of_payment:'Retainer'},{...base,payment_id:2,retainer_id:1,customer_invoice_id:1,payment_amount:150,payment_date:'2025-03-02',created_at:'2025-03-02',note:'[reversal of payment #1] mistaken draw',form_of_payment:'Retainer'},{...base,payment_id:3,retainer_id:2,customer_invoice_id:1,payment_amount:-50,payment_date:'2025-04-02',created_at:'2025-04-02',form_of_payment:'Retainer'}];
  d.transfers=[{...base,transfer_id:1,source_retainer_id:1,destination_retainer_id:2,amount:50,created_at:'2025-04-01'}];
  const p=model.prepare(d),r=model.report(p);expect(r.totals.gross_cash_received).to.equal(100);expect(r.totals.cash_returned).to.equal(25);expect(r.totals.collected).to.equal(33.33);expect(r.totals.noncash_applications).to.equal(16.67);expect(p.collectionEvents.slice(0,2).map(e=>e.cash)).to.deep.equal([10000,-10000]);
 });
 it('reports a legacy NSF cancellation separately from cash and concessions',()=>{
  const d=empty();
  d.applications=[{account_id:1,customer_id:1,billing_entity_id:1,application_id:1,
   source_kind:'legacy_reversal_cancellation',amount:'25.16',direction:1,effective_date:'2025-11-01'}];
  const report=model.report(model.prepare(d));
  expect(report.events.map(e=>e.kind)).to.deep.equal(['legacy NSF cancellation']);
  expect(report.totals).to.include({collected:0,noncash_applications:0});
 });
 it('held receipt money only becomes collected when applied, while a memo credit is noncash',()=>{
  const d=empty(),base={account_id:1,customer_id:1,billing_entity_id:1};d.receipts=[{...base,receipt_id:1,source_kind:'manual',amount:100,receipt_date:'2025-01-01'}];d.creditLots=[{...base,credit_id:1,kind:'held_receipt',amount:100,effective_date:'2025-01-01'},{...base,credit_id:2,kind:'statement_credit',amount:20,effective_date:'2025-01-01'}];d.applications=[{...base,application_id:1,credit_id:1,direction:1,amount:60,effective_date:'2025-02-01'},{...base,application_id:2,credit_id:2,direction:1,amount:20,effective_date:'2025-02-01'}];d.creditEvents=[{...base,credit_id:1,direction:-1,amount:60,effective_date:'2025-02-01'},{...base,credit_id:2,direction:-1,amount:20,effective_date:'2025-02-01'}];expect(model.report(model.prepare(d)).totals).to.include({gross_cash_received:100,collected:60,noncash_applications:20,held_receipt_credit:40,statement_credit:0});
 });
 it('allocates recurring fees to covered effort once with the actual-hour cost snapshot',()=>{
  const d=empty(),base={account_id:1,customer_id:1,billing_entity_id:1};d.invoices=[{...base,customer_invoice_id:1,created_at:'2025-01-01',invoice_date:'2025-02-01',invoice_file_location:'sent.pdf',total_charges:300}];d.work=[{...base,transaction_id:1,customer_invoice_id:1,transaction_type:'Charge',transaction_date:'2025-02-01',quantity:1,unit_cost:300,total_transaction:300,is_transaction_billable:true},{...base,transaction_id:2,transaction_type:'Time',transaction_date:'2025-01-15',quantity:2,unit_cost:100,total_transaction:200,is_transaction_billable:false,is_excess_to_subscription:false,cost_rate_snapshot:30,cost_rate_source:'recorded',cost_snapshot_at:'2025-01-15',actual_duration_minutes:120,duration_source:'tracker actual'}];d.occurrences=[{transaction_id:1,period_start:'2025-01-01',period_end:'2025-01-31'}];const r=model.report(model.prepare(d));expect(r.totals).to.include({net_billed:300,cohort_standard_value:200,recurring_fees:300,covered_hours:2,labor_cost:60,margin:240,billing_realization_pct:150});expect(r.attribution.reduce((n,a)=>n+a.net_billed,0)).to.equal(300);expect(r.attribution.find(a=>a.work_id===2).net_billed).to.equal(300);
 });
 it('raw and held tracker reports keep worked-for attribution separate from legacy billing scope',async()=>{
  const d=empty();d.entities=[{billing_entity_id:1,name:'Tax'},{billing_entity_id:2,name:'Advisory'}];
  d.trackers=[{timesheet_entry_id:1,billing_entity_id:1,date:'2025-03-01',duration:120,category:'Accounting',is_processed:false,is_deleted:false},{timesheet_entry_id:2,billing_entity_id:1,date:'2025-04-01',duration:60,category:'Accounting',is_processed:false,is_deleted:false}];
  d.legacyScopes=d.trackers.map(t=>({table_name:'timesheet_entries',record_id:t.timesheet_entry_id,billing_entity_id:1,reporting_entity_id:2,reporting_basis:'legacy attribution: tracker entity'}));
  d.options=model.options({year:2025,entityId:2,asOf:'2025-03-31'});const prepared=model.prepare(d);
  expect(prepared.trackers[0]).to.include({billing_entity_id:1,worked_for_entity_id:2});
  const original=model.load;try{model.load=async()=>prepared;const result=await require('../../../src/endpoints/analytics/analytics-service').getTimeAllocation(null,1,{year:2025});expect(result.trackerByCategory).to.deep.equal([{category:'Accounting',hours:2,entries:1}]);expect(result.summary.held_hours).to.equal(2);}finally{model.load=original;}
 });
 it('capacity obeys the as-of boundary while retaining inactive employees',async()=>{
  const d=empty();d.options=model.options({year:2025,asOf:'2025-03-31'});d.work=[{transaction_id:1,logged_for_user_id:3,transaction_type:'Time',transaction_date:'2025-03-01',quantity:2},{transaction_id:2,logged_for_user_id:3,transaction_type:'Time',transaction_date:'2025-04-01',quantity:1}];d.users=[{user_id:3,display_name:'Former staff',is_user_active:false}];const prepared=model.prepare(d),original=model.load;
  try{model.load=async()=>prepared;const result=await require('../../../src/endpoints/analytics/analytics-service').getTaxSeasonCapacity(null,1,{year:2025});expect(result.current).to.have.length(1);expect(result.current[0]).to.include({hours:2,is_active:false,user_id:3});}finally{model.load=original;}
 });

 it('preserves the cash share of mixed retainer funding through two rebills and partial reapplication',()=>{
  const d=empty(),base={account_id:1,customer_id:1,billing_entity_id:1};
  d.invoices=[1,2,3].map(n=>({...base,customer_invoice_id:n,created_at:'2025-03-01',invoice_date:'2025-03-01',invoice_file_location:`sent${n}.pdf`,total_charges:150}));
  d.retainers=[{...base,retainer_id:1,starting_amount:-100,created_at:'2025-01-01',form_of_payment:'check'}];
  d.retainerEvents=[{...base,event_id:1,root_retainer_id:1,kind:'adjustment',amount:50,balance_delta:-50,event_date:'2025-01-02',created_at:'2025-01-02'}];
  d.payments=[{...base,payment_id:1,retainer_id:1,customer_invoice_id:1,payment_amount:-150,payment_date:'2025-02-01',created_at:'2025-02-01',form_of_payment:'Retainer'}];
  d.obligations=[1,2,3].map(n=>({...base,obligation_id:n,original_invoice_id:n,amount:150}));
  d.creditLots=[{...base,credit_id:1,kind:'statement_credit',amount:150,effective_date:'2025-03-02',source_key:'rebill/1/application/1'},{...base,credit_id:2,kind:'statement_credit',amount:60,effective_date:'2025-03-03',source_key:'rebill/2/application/3'}];
  d.applications=[
   {...base,application_id:1,obligation_id:1,amount:150,direction:1,compatibility_payment_id:1,source_kind:'retainer_draw',effective_date:'2025-03-01'},
   {...base,application_id:2,obligation_id:1,amount:150,direction:-1,reversal_of:1,source_kind:'reversal',effective_date:'2025-03-02'},
   {...base,application_id:3,obligation_id:2,amount:60,direction:1,credit_id:1,source_kind:'statement_credit',effective_date:'2025-03-02'},
   {...base,application_id:4,obligation_id:2,amount:60,direction:-1,reversal_of:3,source_kind:'reversal',effective_date:'2025-03-03'},
   {...base,application_id:5,obligation_id:3,amount:60,direction:1,credit_id:2,source_kind:'statement_credit',effective_date:'2025-03-03'}
  ];
  const partial=JSON.parse(JSON.stringify(d));partial.applications[2].amount=0.01;partial.applications[3].amount=0.01;partial.applications[4].amount=0.01;partial.applications[4].credit_id=1;
  const p=model.prepare(d);expect(p.collectionEvents.map(e=>e.cash)).to.deep.equal([10000,-10000,4000,-4000,4000]);
  expect(model.report(p).totals).to.include({gross_cash_received:100,collected:40,noncash_applications:20,retainer_use:60});
  expect(model.report(model.prepare(partial)).totals).to.include({collected:0.01,retainer_use:0.01});
 });
 it('gives a skipped recurring charge no work value, entry or WIP',()=>{
  const d=empty(),base={account_id:1,customer_id:1,billing_entity_id:1,transaction_type:'Charge',transaction_date:'2025-02-01',quantity:1};
  d.work=[{...base,transaction_id:1,unit_cost:300,total_transaction:300,is_transaction_billable:false},{...base,transaction_id:2,unit_cost:40,total_transaction:40,is_transaction_billable:false},{...base,transaction_id:3,unit_cost:125,total_transaction:125,is_transaction_billable:true}];
  d.occurrences=[{transaction_id:1,state:'skipped'},{transaction_id:3,state:'generated'},{transaction_id:null,state:'skipped'}];
  const r=model.report(model.prepare(d));expect(r.totals).to.include({work_entered_value:165,nonbillable_work_value:40,billable_work_value:125,entries:2});expect(r.work.map(w=>w.work_id)).to.deep.equal([2,3]);
 });
 it('counts a recurring fee and its covered effort once in the surviving replacement cohort',()=>{
  const d=empty(),base={account_id:1,customer_id:1,billing_entity_id:1};
  d.invoices=[1,2].map(n=>({...base,customer_invoice_id:n,created_at:`2025-02-0${n}`,invoice_date:`2025-02-0${n}`,invoice_file_location:`sent${n}.pdf`,total_charges:n===1?300:320}));
  d.work=[{...base,transaction_id:1,customer_invoice_id:1,transaction_type:'Charge',transaction_date:'2025-02-01',quantity:1,unit_cost:300,total_transaction:300,is_transaction_billable:true},{...base,transaction_id:2,transaction_type:'Time',transaction_date:'2025-01-15',quantity:2,unit_cost:100,total_transaction:200,is_transaction_billable:false,is_excess_to_subscription:false,cost_rate_snapshot:30,cost_rate_source:'recorded',cost_snapshot_at:'2025-01-15',actual_duration_minutes:120,duration_source:'tracker actual'}];
  d.occurrences=[{transaction_id:1,period_start:'2025-01-01',period_end:'2025-01-31'}];
  d.voids=[{...base,void_id:1,original_invoice_id:1,amount:300,effective_date:'2025-02-02'}];d.rebills=[{...base,original_invoice_id:1,replacement_invoice_id:2,lines:[{amount:320,description:'Corrected recurring fee'}]}];
  d.issues=[{...base,invoice_id:2,issued_at:'2025-02-02',payload:{transactions:{allTransactionRecords:[{is_transaction_billable:true,total_transaction:320}]}}}];
  expect(model.report(model.prepare(d)).totals).to.include({net_billed:320,recurring_fees:300,fixed_fees:300,labor_cost:60,cohort_hours:2});
 });
 it('keeps covered effort in its recurring period cohort when a later statement also lists it',()=>{
  const d=empty(),base={account_id:1,customer_id:1,billing_entity_id:1};
  d.invoices=[{...base,customer_invoice_id:1,created_at:'2025-02-01',invoice_date:'2025-02-01',invoice_file_location:'jan.pdf',total_charges:300},{...base,customer_invoice_id:2,created_at:'2025-03-01',invoice_date:'2025-03-01',invoice_file_location:'feb.pdf',total_charges:100}];
  d.work=[{...base,transaction_id:1,customer_invoice_id:1,transaction_type:'Charge',transaction_date:'2025-02-01',quantity:1,unit_cost:300,total_transaction:300,is_transaction_billable:true},
   // January covered work, stamped on the March statement.
   {...base,transaction_id:2,customer_invoice_id:2,transaction_type:'Time',transaction_date:'2025-01-15',quantity:2,unit_cost:100,total_transaction:200,is_transaction_billable:false,is_excess_to_subscription:false,cost_rate_snapshot:30,cost_rate_source:'recorded',cost_snapshot_at:'2025-01-15',actual_duration_minutes:120,duration_source:'tracker actual'},
   {...base,transaction_id:3,customer_invoice_id:2,transaction_type:'Charge',transaction_date:'2025-03-01',quantity:1,unit_cost:100,total_transaction:100,is_transaction_billable:true}];
  d.occurrences=[{transaction_id:1,period_start:'2025-01-01',period_end:'2025-01-31'},{transaction_id:3,period_start:'2025-02-01',period_end:'2025-02-28'}];
  const r=model.report(model.prepare(d)),cohort=n=>r.cohorts.find(c=>c.invoice_id===n);
  expect(cohort(1)).to.include({net_billed:300,standard_value:200,actual_hours:2,labor_cost:60});
  expect(cohort(2)).to.include({net_billed:100,standard_value:100,actual_hours:0,labor_cost:0});
  expect(r.attribution.filter(a=>a.work_id===2).map(a=>[a.invoice_id,a.net_billed])).to.deep.equal([[1,300]]);
  expect(r.totals).to.include({cohort_net_billed:400,cohort_standard_value:300,cohort_hours:2,labor_cost:60,recurring_fees:400});
 });
 // January covered work is stamped on the March statement; the January fee
 // statement is voided and rebilled.
 const rebillFixture=({replacementEntity=1,refs=false}={})=>{
  const d=empty(),base={account_id:1,customer_id:1,billing_entity_id:1};
  d.invoices=[{...base,customer_invoice_id:1,created_at:'2025-02-01',invoice_date:'2025-02-01',invoice_file_location:'jan.pdf',total_charges:300},
   {...base,customer_invoice_id:2,billing_entity_id:replacementEntity,created_at:'2025-02-02',invoice_date:'2025-02-02',invoice_file_location:'rebill.pdf',total_charges:320},
   {...base,customer_invoice_id:3,created_at:'2025-03-01',invoice_date:'2025-03-01',invoice_file_location:'feb.pdf',total_charges:100}];
  d.work=[{...base,transaction_id:1,customer_invoice_id:1,transaction_type:'Charge',transaction_date:'2025-02-01',quantity:1,unit_cost:300,total_transaction:300,is_transaction_billable:true},
   {...base,transaction_id:2,customer_invoice_id:3,transaction_type:'Time',transaction_date:'2025-01-15',quantity:2,unit_cost:100,total_transaction:200,is_transaction_billable:false,is_excess_to_subscription:false,cost_rate_snapshot:30,cost_rate_source:'recorded',cost_snapshot_at:'2025-01-15',actual_duration_minutes:120,duration_source:'tracker actual'},
   {...base,transaction_id:3,customer_invoice_id:3,transaction_type:'Charge',transaction_date:'2025-03-01',quantity:1,unit_cost:100,total_transaction:100,is_transaction_billable:true}];
  d.occurrences=[{...base,transaction_id:1,period_start:'2025-01-01',period_end:'2025-01-31'},{...base,transaction_id:3,period_start:'2025-02-01',period_end:'2025-02-28'}];
  d.voids=[{...base,void_id:1,original_invoice_id:1,amount:300,effective_date:'2025-02-02'}];
  d.rebills=[{...base,original_invoice_id:1,replacement_invoice_id:2,lines:[{amount:320,description:'Corrected recurring fee',...(refs?{originalTransactionId:1}:{})}]}];
  d.issues=[{...base,billing_entity_id:replacementEntity,invoice_id:2,issued_at:'2025-02-02',payload:{transactions:{allTransactionRecords:[{is_transaction_billable:true,total_transaction:320}]}}}];
  return d;
 };
 const ownership=r=>({cohorts:[...r.cohorts].sort((a,b)=>a.invoice_id-b.invoice_id),attribution:r.attribution.map(a=>[a.invoice_id,a.work_id,a.net_billed,a.hours,a.labor_cost]).sort((a,b)=>a[0]-b[0]||a[1]-b[1])});
 it('a replacement without line references inherits its original covered work regardless of invoice row order',()=>{
  const forward=model.report(model.prepare(rebillFixture())),reversedInput=rebillFixture();reversedInput.invoices.reverse();
  const reversed=model.report(model.prepare(reversedInput));
  expect(ownership(reversed)).to.deep.equal(ownership(forward));
  for(const r of [forward,reversed]){
   const cohort=n=>r.cohorts.find(c=>c.invoice_id===n);
   expect(cohort(2)).to.include({net_billed:320,standard_value:200,actual_hours:2,labor_cost:60});
   expect(cohort(3)).to.include({net_billed:100,standard_value:100,actual_hours:0,labor_cost:0});
   expect(r.attribution.filter(a=>a.work_id===2).map(a=>a.invoice_id)).to.deep.equal([2]);
  }
 });
 it('a cross-business rebill keeps covered work matched to the recurring occurrence business and moves it to the replacement',()=>{
  const p=model.prepare(rebillFixture({replacementEntity:2,refs:true})),r=model.report(p),cohort=n=>r.cohorts.find(c=>c.invoice_id===n);
  expect(cohort(2)).to.include({billing_entity_id:2,net_billed:320,standard_value:200,actual_hours:2,labor_cost:60});
  expect(cohort(3)).to.include({billing_entity_id:1,net_billed:100,standard_value:100,actual_hours:0,labor_cost:0});
  expect(r.attribution.filter(a=>a.work_id===2).map(a=>[a.invoice_id,a.worked_for_entity_id,a.billed_by_entity_id,a.labor_cost])).to.deep.equal([[2,1,2,60]]);
  expect(model.summarize(p,{entityId:2})).to.include({cohort_hours:2,known_labor_cost:60,recurring_fees:300});
  expect(model.summarize(p,{entityId:1})).to.include({cohort_hours:0,known_labor_cost:0,recurring_fees:100});
 });
 it('client rates keep a next-year credit memo with the corrected statement, never as charges in two years',async()=>{
  const d=empty(),base={account_id:1,customer_id:1,billing_entity_id:1};d.customers=[{customer_id:1,display_name:'Client'}];
  d.invoices=[{...base,customer_invoice_id:1,created_at:'2024-06-01',invoice_date:'2024-06-01',invoice_file_location:'sent.pdf',total_charges:100}];
  d.work=[{...base,transaction_id:1,customer_invoice_id:1,transaction_type:'Time',transaction_date:'2024-05-15',quantity:1,unit_cost:100,total_transaction:100,is_transaction_billable:true,cost_rate_snapshot:30,cost_rate_source:'recorded',cost_snapshot_at:'2024-05-15',actual_duration_minutes:60,duration_source:'tracker actual'}];
  d.memos=[{...base,memo_id:1,original_invoice_id:1,amount:20,effective_date:'2025-02-01'}];
  const q={where:()=>q,then:resolve=>resolve([])};
  const result=await require('../../../src/endpoints/analytics/analytics-service').getClientRates(()=>q,1,{year:2025,yearsBack:2,asOf:'2025-12-31',recordedThrough:'2026-09-26T12:00:00Z'},model.prepare(d));
  const years=result.clients[0].years;
  expect(years[2024]).to.include({cohort_net_billed:80,time_billed:80,charges_billed:0,effective_rate:80,net_billed:100});
  // The memo's effective year still reports period net billed, but no charges.
  expect(years[2025]).to.include({cohort_net_billed:0,time_billed:0,charges_billed:0,credit_memos:20,net_billed:-20});
  for(const row of Object.values(years))for(const field of ['reconciliation','unused_retainer_cash','unapplied_cash'])
   expect(row).not.to.have.property(field);
 });

});
// D1: an issued statement's stored totals are net of write-offs the engine folded
// into transactionsTotal (showWriteOffs off). Gross must be rebuilt from lines, so
// the concession is counted once and net billed equals the statement's own charges.
describe('D1 issued statements reconcile gross, prebill concessions and net with the ledger',()=>{
 const wo=(amount,job)=>({writeoff_id:1,customer_id:1,customer_job_id:job,customer_invoice_id:null,writeoff_amount:amount});
 const line=(id,total)=>({transaction_id:id,customer_id:1,customer_job_id:5,transaction_type:'Time',transaction_date:'2025-04-01',quantity:2,unit_cost:100,total_transaction:total,is_transaction_billable:true});
 // Builds the payload exactly as transactionCalculations and writeOffCalculations
 // do: hidden write-offs ride in their job group and in the stored total_charges,
 // shown ones sit in writeOffTotal (and total_write_offs) instead.
 function issued({lines=[],writeoffs=[],show}){
  const w=writeoffs.reduce((n,r)=>n+Number(r.writeoff_amount),0),gross=lines.reduce((n,r)=>n+Number(r.total_transaction),0);
  const groups=[];
  if(lines.length)groups.push({jobID:5,jobTotal:gross,jobWriteOffTotal:0,jobWriteOffRecords:[],transactionRecords:lines});
  if(!show)for(const r of writeoffs){
   const g=groups.find(x=>x.jobID===r.customer_job_id);
   if(g){g.jobTotal+=Number(r.writeoff_amount);g.jobWriteOffTotal+=Number(r.writeoff_amount);g.jobWriteOffRecords.push(r);}
   else groups.push({jobID:r.customer_job_id,jobTotal:Number(r.writeoff_amount),jobWriteOffTotal:Number(r.writeoff_amount),jobWriteOffRecords:[r],transactionRecords:[]});
  }
  const transactionsTotal=groups.reduce((n,g)=>n+g.jobTotal,0),writeOffTotal=show?w:0;
  const payload={transactions:{transactionsTotal,transactionRecords:groups,allTransactionRecords:lines},
   writeOffs:{writeOffTotal,writeOffRecords:show?writeoffs:[],allWriteOffRecords:show?writeoffs:writeoffs.filter(r=>r.customer_job_id)}};
  const d={options:model.options({year:2025,asOf:'2025-12-31',recordedThrough:'2026-09-26T12:00:00Z'}),policy:{legacy_before:'2026-01-01'},accountId:1};
  for(const name of ['work','trackers','invoices','issues','payments','writeoffs','retainers','retainerEvents','transfers','obligations','applications','receipts','creditLots','creditEvents','receiptEvents','memos','memoReversals','voids','rebills','refunds','occurrences','estimates','legacyScopes','attributions','customers','users','jobs','descriptions','jobTypes','entities'])d[name]=[];
  d.invoices=[{customer_invoice_id:1,customer_id:1,billing_entity_id:1,invoice_number:'D1',invoice_date:'2025-05-01',created_at:'2025-05-01T00:00:00',total_charges:transactionsTotal,total_write_offs:writeOffTotal}];
  d.issues=[{invoice_id:1,billing_entity_id:1,issued_at:'2025-05-01T12:00:00Z',payload}];
  return model.report(model.prepare(d));
 }
 // Ledger reading of the same statement: charges net of every statement-level concession.
 const ledgerNet=({lines=[],writeoffs=[]})=>lines.reduce((n,r)=>n+r.total_transaction,0)+writeoffs.reduce((n,r)=>n+r.writeoff_amount,0);
 for(const [kind,job] of [['job-linked',5],['general',null]])for(const show of [false,true])
  it(`zero-line credit statement, ${kind} $30 write-off, showWriteOffs ${show}: gross 0, concession 30, net -30`,()=>{
   const input={writeoffs:[wo(-30,job)],show},r=issued(input);
   expect(r.totals).to.include({gross_billed:0,prebill_concessions:30,net_billed:-30,total_billed:-30,cohort_net_billed:-30});
   expect(r.cohorts[0]).to.include({gross_billed:0,prebill_concessions:30,net_billed:-30});
   expect(r.totals.net_billed).to.equal(ledgerNet(input));
  });
 for(const [kind,job] of [['job-linked',5],['general',null]])for(const show of [false,true])
  it(`statement with work lines, ${kind} $20 write-off, showWriteOffs ${show}: gross 200, concession 20, net 180`,()=>{
   const input={lines:[line(1,200)],writeoffs:[wo(-20,job)],show},r=issued(input);
   expect(r.totals).to.include({gross_billed:200,prebill_concessions:20,net_billed:180});
   expect(r.totals.net_billed).to.equal(ledgerNet(input));
  });
 for(const show of [false,true])it(`work lines with no write-off, showWriteOffs ${show}: unchanged`,()=>{
  expect(issued({lines:[line(1,200)],show}).totals).to.include({gross_billed:200,prebill_concessions:0,net_billed:200});
 });
 for(const show of [false,true])it(`job-linked and general write-offs on one statement are both concessions, showWriteOffs ${show}`,()=>{
  const input={lines:[line(1,200)],writeoffs:[{...wo(-20,5),writeoff_id:1},{...wo(-10,null),writeoff_id:2}],show},r=issued(input);
  expect(r.totals).to.include({gross_billed:200,prebill_concessions:30,net_billed:170});
  expect(r.totals.net_billed).to.equal(ledgerNet(input));
 });
});
