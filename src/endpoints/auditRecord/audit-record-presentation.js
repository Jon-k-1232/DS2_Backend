'use strict';
// Presentation only: no financial calculations or mutations belong here.
const {createHash}=require('crypto');
const sha256=b=>createHash('sha256').update(b).digest('hex');
const money=v=>Number(v || 0).toLocaleString('en-US',{style:'currency',currency:'USD'});
const time=v=>new Intl.DateTimeFormat('en-US',{timeZone:'America/Phoenix',dateStyle:'medium',timeStyle:'short'}).format(new Date(v));
const date=v=>v?new Intl.DateTimeFormat('en-US',{timeZone:'UTC',dateStyle:'medium'}).format(new Date(String(v).slice(0,10)+'T12:00:00Z')):'Not recorded';
const TYPES={client:'Client record',full_evidence:'Full evidence record'};
const entities={legacy_work_cost_estimates:'Historical labor cost estimate',recurring_plan_cutovers:'Recurring cutover',recurring_charge_occurrences:'Recurring period',recurring_occurrence_events:'Recurring charge history',credit_memos:'Credit memo',credit_memo_lines:'Credited charge',credit_memo_reversals:'Credit memo reversal',invoice_voids:'Original invoice void',rebill_links:'Corrected invoice',client_refunds:'Money returned to client',correction_postings:'Invoice correction',billing_cutover_amendments:'Corrected legacy cutover',legacy_billing_scopes:'Legacy opening scope',ar_derivations:'Reconstructed legacy aging',ar_obligations:'Original invoice obligation',payment_receipts:'Cash received once',ar_applications:'Invoice application',client_credit_lots:'Held client credit',client_credit_events:'Credit use or transfer',receipt_events:'Receipt action',ar_obligation_carriers:'Debt carried forward',billing_entities:'Billing business',billing_entity_aliases:'Tracker spelling',billing_entity_invoice_sequences:'Invoice numbering',billing_cutovers:'Legacy business cutover',legacy_financial_entity_attributions:'Legacy business attribution',billing_entity_reviews:'Business assignment review',billing_entity_resolutions:'Confirmed business assignment',billing_cutover_positions:'Carried legacy balance',billing_cutover_links:'Legacy balance carried forward',billing_credit_transfers:'Credit transfer between businesses',financial_requests:'Saved billing action',customers:'Customer profile',customer_information:'Contact information',customer_jobs:'Job',customer_transactions:'Work',
 customer_payments:'Payment',customer_writeoffs:'Write-off',customer_retainers_and_prepayments:'Retainer',customer_invoices:'Invoice balance',
 recurring_customers:'Recurring billing',customer_rate_agreements:'Rate agreement',customer_quotes:'Quote',retainer_events:'Retainer adjustment',
 duplicate_flags:'Duplicate review',duplicate_history:'Duplicate review history',invoice_issues:'Invoice issuance',invoice_history:'Invoice history',
 invoice_revisions:'Invoice PDF archive',invoice_statement_members:'Locked statement item',invoice_exceptions:'Bounced check exception',
 invoice_exception_payments:'Payment reversal authorization',customer_payments_processed:'Payment awaiting review',timesheet_entries:'Time awaiting review',
 ai_time_tracker_transaction_suggestions:'Suggested work',ai_category_training_examples:'Work import confirmation',ledger_normalization_log:'Historical correction',
 audit_records:'Printed record',audit_actions:'Archived document access',users:'Staff profile',accounts:'Firm profile',account_information:'Firm contact information',
 customer_job_types:'Job type',customer_job_categories:'Job category',customer_general_work_descriptions:'Work description'};
const fields={name:'Business name',legal_name:'Legal business name',alias:'Tracker spelling',invoice_prefix:'Invoice prefix',active:'Active',is_default:'Default business',opening_amount:'Opening balance',basis:'Attribution basis',total_transaction:'Charge',unit_cost:'Rate',quantity:'Quantity',transaction_date:'Work date',detailed_work_description:'Work description',
 is_billable:'Billable',is_recurring:'Recurring billing',is_customer_active:'Customer active',is_commercial_customer:'Business customer',is_transaction_billable:'Billable',is_excess_to_subscription:'Outside subscription',payment_amount:'Payment amount',payment_date:'Payment date',
 payment_method:'Payment method',form_of_payment:'Payment method',payment_reference_number:'Check / reference',writeoff_amount:'Write-off amount',writeoff_reason:'Reason',writeoff_date:'Write-off date',
 total_amount_due:'Amount due',remaining_balance:'Remaining balance',total_charges:'Charges',total_payments:'Payments applied',total_writeoffs:'Write-offs applied',
 total_retainer:'Retainer applied',invoice_number:'Invoice number',invoice_date:'Invoice date',is_paid_in_full:'Paid in full',date_paid_in_full:'Paid date',
 starting_amount:'Deposit amount',current_amount:'Available retainer',is_retainer_active:'Retainer active',retainer_date:'Deposit date',
 retainer_display_name:'Retainer name',retainer_type:'Deposit type',balance_delta:'Retainer credit used / returned',remaining_balance_on_invoice:'Remaining balance',total_write_offs:'Write-offs applied',total_retainers:'Retainer available',is_invoice_paid_in_full:'Paid in full',available_before:'Available before',available_after:'Available after',
 event_date:'Effective date',amount:'Amount',method:'Method',reference:'Check / reference',kind:'Type',direction:'Credit direction',state:'Status',status:'Status',
 display_name:'Display name',customer_name:'Customer name',first_name:'First name',last_name:'Last name',email:'Email',phone:'Phone',note:'Note',notes:'Notes',
 reason:'Reason',resolution_reason:'Resolution reason',credit_selection_reason:'Credit statement reason',current_job_total:'Job total',agreed_job_amount:'Agreed price',
 job_quote_amount:'Quoted price',is_job_complete:'Job complete',is_quote:'Quote',job_status:'Job progress',transaction_type:'Entry type',
 condition:'Condition',revision:'Revision',issued_amount:'Issued amount',event:'Action',action:'Action',record_type:'Record type',duration:'Minutes',
 generated_by_name:'Generated by',actor_name:'Posted by',source_file:'Import file',timesheet_name:'Timesheet',date:'Date',hourly_rate:'Hourly rate'};
const words={bulk_review_request:'Bulk work review requested',bulk_review_entry:'Bulk work review result',
 bounced_check:'Bounced check',flagged:'Flagged for review',reversed:'Reversed',resolved_roll_forward:'Roll into next invoice',resolved_revision:'Revised invoice issued',
 roll_forward:'Roll into next invoice',open:'Awaiting review',dismissed:'Dismissed',removed:'Removed',source_removed:'Source removed',flag:'Flagged',scan:'Checked for duplicates',
 dismiss:'Dismissed',remove:'Removed',finalized:'Finalized (sent and locked)',audit_record_reprint:'Printed record reopened',invoice_reprint:'Invoice reopened',issued:'Finalized (sent and locked)',exception_flagged:'Bounced check flagged',exception_reversed:'Bounced payment reversed',exception_resolved_roll_forward:'Balance will roll into next invoice',exception_resolved_revision:'Revised invoice issued',
 transaction:'Work',payment:'Payment',writeoff:'Write-off',retainer:'Retainer',refund:'Refund',adjustment:'Adjustment',increase:'Increase',decrease:'Decrease',
 client:'Client record',full_evidence:'Full evidence record'};
function human(s,entity) {
 if(entity==='legacy_work_cost_estimates' && s==='standard_value_snapshot')return 'Standard value stored at migration';
 return fields[s] || String(s).replace(/_/g,' ').replace(/^./,c=>c.toUpperCase());
}
const technical=k=>/(^id$|_id$|_ids$|^created_|^updated_|^modified_|^deleted_|_key$|_slug$|_hash$|sha256|correlation|transaction_id|^source$|^table_name$|_location$|^issued_by$|^actor_id$|^generated_by$|^resolved_by$|^detected_by$|^byte_length$|^content_|^chain_|^previous_customer)/.test(k);
const structured=v=>v!==null && typeof v==='object';
const payload=k=>/snapshot|payload|renderer|^detail$|^before_value$|^after_value$/.test(k);
const monetary=k=>/(^|_)(amount|balance|cost|price|rate|total|credit|available)(_|$)|^retainer_used$/.test(k) && !/(^|_)(type|state|status|reason|id|date|name|hours|minutes|duration|quantity|count|percent)(_|$)/.test(k);
const meaningful=v=>v!==null && v!==undefined && v!=='';
function businessText(value) {
 return String(value).replace(/\[retainer_draw:\d+\]/g,'Retainer applied')
  .replace(/\[reversal of payment #\d+\]/g,'Bounced check reversal:')
  .replace(/\[absorbed_by:([^@\]]+)@[^\]]+\]/g,'Balance carried to $1')
  .replace(/\b(customer_[a-z_]+|invoice_[a-z_]+|audit_[a-z_]+)\b/g,key=>entities[key] || 'account evidence');
}
function formatted(k,v) {
 if(v==null || v==='')return 'Not set';
 if(typeof v==='boolean')return v?'Yes':'No';
 if(monetary(k) && Number.isFinite(Number(v)))return money(v);
 if(/date$/.test(k) && /^\d{4}-\d{2}-\d{2}/.test(String(v)))return date(v);
 return words[v] || String(v);
}
function descriptor(v) {
 const bytes=Buffer.from(JSON.stringify(v),'utf8');
 return {type:v?.type==='Buffer'?'Binary attachment (JSON encoding)':Array.isArray(v)?'Array':structured(v)?'Object':'Text',byte_length:bytes.length,sha256:sha256(bytes)};
}
function changesOf(e) {
 return e.reconstructed?Object.fromEntries(Object.entries(e.after_value || {}).map(([k,v])=>[k,{before:null,after:v}])):e.changes || {};
}
function references(entries, referenceData={}) {
 const maps={};
 for(const e of entries.flatMap(x=>x.events)) {
  if(!maps[e.entity])maps[e.entity]=new Map();
  // Labels for deleted records survive, and later edits never replace a label
  // during replay. Initial state comes from earliest captured before-images.
  if(!maps[e.entity].has(String(e.entity_id)))maps[e.entity].set(String(e.entity_id),e.before_value || e.after_value || {});
 }
 const refs={...referenceData.current};
 for(const change of [...(referenceData.changes || [])].reverse())refs[change.key]=change.before;
 return {maps,refs,referenceChanges:referenceData.changes || [],cursor:0};
}
function prepareReference(ctx,e) {
 if(!e.reconstructed)while(ctx.cursor<ctx.referenceChanges.length && BigInt(ctx.referenceChanges[ctx.cursor].event_id)<=BigInt(e.event_id)) {
  const c=ctx.referenceChanges[ctx.cursor++];ctx.refs[c.key]=c.after;
 }
 if(e.after_value){if(!ctx.maps[e.entity])ctx.maps[e.entity]=new Map();ctx.maps[e.entity].set(String(e.entity_id),e.after_value);}
}
const rowFor=(ctx,table,id)=>ctx.maps[table]?.get(String(id)) || {};
function jobName(row,ctx) {
 const job=rowFor(ctx,'customer_jobs',row.customer_job_id);
 return ctx.refs['job:'+ (row.job_type_id || job.job_type_id)] || 'Client work';
}
function invoiceName(row,ctx) {
 const invoice=rowFor(ctx,'customer_invoices',row.invoice_id || row.customer_invoice_id);
 return row.invoice_number || invoice.invoice_number || 'invoice';
}
function label(e,ctx) {
 const r=e.after_value || e.before_value || {};
 if(e.entity==='customer_transactions')return `${jobName(r,ctx)}${r.detailed_work_description?' - '+r.detailed_work_description:''} work on ${date(r.transaction_date)}`;
 if(e.entity==='customer_jobs')return `${jobName(r,ctx)} job`;
 if(e.entity==='customer_payments')return `Payment${r.payment_reference_number?' - check / reference #'+r.payment_reference_number:''}${r.payment_date?' on '+date(r.payment_date):''}`;
 if(e.entity==='invoice_statement_members') {
  const snapshot=r.snapshot || {};
  const amount=snapshot.total_transaction ?? snapshot.payment_amount ?? snapshot.writeoff_amount ?? snapshot.current_amount ?? snapshot.amount ?? snapshot.remaining_balance_on_invoice;
  const day=snapshot.transaction_date || snapshot.payment_date || snapshot.writeoff_date || snapshot.event_date;
  return `${entities[r.table_name] || 'Statement item'}${day?' on '+date(day):''}${amount!=null?' '+money(r.table_name==='customer_retainers_and_prepayments'?Math.abs(Number(amount)):amount):''} (statement copy)`;
 }
 if(e.entity==='customer_invoices' || /^invoice_/.test(e.entity))return `${entities[e.entity]} - ${invoiceName(r,ctx)}`;
 if(e.entity==='customer_retainers_and_prepayments')return r.parent_retainer_id?'Retainer availability':`Retainer${r.retainer_display_name?' - '+r.retainer_display_name:''}`;
 return entities[e.entity] || 'Account record';
}
function clientValue(k,v) {
 if(v!=null && ['current_amount','starting_amount','total_retainers'].includes(k))return money(Math.abs(Number(v)));
 return businessText(formatted(k,v));
}
function detail(e,ctx,index) {
 const changes=changesOf(e),r=e.after_value || e.before_value || {}, shown=[], omitted=[],summaries=[];
 const invoiceSnapshot=e.entity==='customer_invoices' && r.parent_invoice_id;
 const retainerSnapshot=e.entity==='customer_retainers_and_prepayments' && r.parent_retainer_id;
 for(const [key,v] of Object.entries(changes)) {
  if(invoiceSnapshot && !['remaining_balance_on_invoice','is_invoice_paid_in_full','notes'].includes(key) ||
     retainerSnapshot && !['current_amount','is_retainer_active'].includes(key) ||
     ['ai_source','final_category','uploaded_to_vector_store','source_file','timesheet_name','entity'].includes(key)) {omitted.push(key);continue;}
  if(e.action==='update' && ['logged_for_user_id','customer_job_id','retainer_id'].includes(key)) {
   const title={logged_for_user_id:'Worked by',customer_job_id:'Job',retainer_id:'Retainer'}[key];
   const name=id=>!id?'Not assigned':key==='logged_for_user_id'?(ctx.refs['user:'+id] || 'Staff name not recorded'):key==='customer_job_id'?jobName({customer_job_id:id},ctx):(rowFor(ctx,'customer_retainers_and_prepayments',id).display_name || 'Retainer');
   shown.push({field:key,label:title,before:name(v.before),after:name(v.after),text:`${title}: ${name(v.before)} -> ${name(v.after)}`});continue;
  }
  if(key==='customer_invoice_id' && e.entity!=='customer_invoices') {
   const format=id=>id?invoiceName({customer_invoice_id:id},ctx):'Not issued';
   if(v.before || v.after)shown.push({field:key,label:'Invoice',before:format(v.before),after:format(v.after),text:`Invoice: ${format(v.before)} -> ${format(v.after)}`});
   else omitted.push(key);
   continue;
  }
  if(['billing_entity_id','destination_entity_id'].includes(key)) {
   const name=id=>id?(ctx.refs['business:'+id] || 'Business '+id):'Unassigned';const title=key==='destination_entity_id'?'To business':'Billing business';
   shown.push({field:key,label:title,before:name(v.before),after:name(v.after),text:`${title}: ${name(v.before)} -> ${name(v.after)}`});continue;
  }
  if(payload(key) || structured(v.before) || structured(v.after)) {
   omitted.push(key);continue;
  }
  if(technical(key) || /_at$/.test(key)) {omitted.push(key);continue;}
  if(e.action==='insert' || e.reconstructed || e.action==='delete') {
   const value=e.action==='delete'?v.before:v.after;
   if(meaningful(value))shown.push({field:key,label:human(key),before:null,after:clientValue(key,value),text:`${human(key)}: ${clientValue(key,value)}`});
   else omitted.push(key);
  } else shown.push({field:key,label:human(key),before:clientValue(key,v.before),after:clientValue(key,v.after),text:`${human(key)}: ${clientValue(key,v.before)} -> ${clientValue(key,v.after)}`});
 }
 const structuredKeys=Object.keys(changes).filter(k=>payload(k) || structured(changes[k].before) || structured(changes[k].after));
 if(structuredKeys.length) {
  const hash=r.payload?.pdfSha256 || r.payload?.sha256 || r.payload?.document_sha256 || (r.payload?.originalPdf?.data?sha256(Buffer.from(r.payload.originalPdf.data)):null);
  summaries.push(e.entity==='invoice_revisions'?`Invoice PDF archived${hash?' (SHA-256 '+hash+')':r.payload?'; source snapshot SHA-256 '+descriptor(r.payload).sha256:''}`:
   e.entity==='invoice_statement_members'?'Archived and locked.':
   e.entity==='duplicate_history' || e.entity==='duplicate_flags'?'Duplicate review evidence preserved.':
   e.entity==='invoice_issues'?'Issued invoice contents preserved.':'Supporting evidence preserved.');
 }
 const operation=e.reconstructed?'Reconstructed':e.action==='insert'?'Created':e.action==='delete'?'Removed':e.action==='update'?'Changed':words[e.action] || human(e.action);
 if(!shown.length && !summaries.length)summaries.push(Object.keys(changes).length?'Administrative evidence retained.':'No field values changed.');
 return {event_id:e.event_id,number:index,actor:e.reconstructed && e.actor_user_id?'Historical actor (name at the time unavailable)':e.actor_name || 'Unknown (not recorded)',
  label:label(e,ctx),operation,fields:shown,summaries,reason:businessText(e.reason || r.resolution_reason || r.reason || ''),
  coverage:{fields:Object.keys(changes),shown:shown.map(f=>f.field),omitted}};
}
function business(entry,ctx) {
 const events=entry.events,rows=entity=>events.filter(e=>e.entity===entity),r=e=>e.after_value || e.before_value || {};
 const descriptions=[];
 const duplicate=rows('duplicate_flags').find(e=>e.after_value?.status==='removed');
 const issue=rows('invoice_issues')[0];
 const reversals=rows('customer_payments').filter(e=>Number(e.after_value?.payment_amount)>0);
 if(duplicate)descriptions.push('Duplicate removed - '+(r(duplicate).resolution_reason || duplicate.reason || 'reviewed removal'));
 else if(issue)descriptions.push(`Invoice ${invoiceName(r(issue),ctx)} finalized (sent and locked) - amount due ${money(issue.invoice_total)}`);
 else {
  for(const e of rows('customer_transactions')) {
   const row=r(e),unit=/hour|time/i.test(row.transaction_type)?' h':'';
   const verb=e.action==='delete'?'Work removed':e.action==='update'?'Work changed':'Work';
   const staff=e.reconstructed?null:ctx.refs['user:'+row.logged_for_user_id];
   descriptions.push(`${verb} - ${jobName(row,ctx)}: ${Number(row.quantity || 0)}${unit} x ${money(row.unit_cost)}${staff?' ('+staff+')':''}`);
  }
  for(const e of rows('customer_payments')) {
   const row=r(e),reference=row.payment_reference_number?' #'+row.payment_reference_number:'';
   descriptions.push(reversals.includes(e)?`Bounced check reversal - payment of ${money(row.payment_amount)} on ${invoiceName(row,ctx)}`:
    row.retainer_id?`Retainer applied - ${money(Math.abs(Number(row.payment_amount)))}`:
    `Payment ${e.action==='delete'?'removed':e.action==='update'?'changed':'received'} - ${row.form_of_payment || row.payment_method || 'receipt'}${reference}`);
  }
  for(const e of rows('customer_writeoffs'))descriptions.push(`Write-off${e.action==='delete'?' removed':e.action==='update'?' changed':''} - ${r(e).writeoff_reason || e.reason || 'account credit'}`);
 }
 for(const e of rows('retainer_events')){const row=r(e);descriptions.push(`Retainer ${row.kind}${row.kind==='adjustment'?' ('+row.direction+')':''} - ${money(row.amount)}${row.reference?', '+(row.method || 'reference')+' #'+row.reference:''}${row.reason?', '+row.reason:''}`);}
 for(const e of rows('billing_credit_transfers')){const row=r(e);descriptions.push(`Credit transfer - ${money(row.amount)} from ${ctx.refs['business:'+row.billing_entity_id] || 'source business'} to ${ctx.refs['business:'+row.destination_entity_id] || 'destination business'}; no cash received`);}
 if(!rows('billing_credit_transfers').length && !rows('retainer_events').length && !rows('customer_payments').some(e=>r(e).retainer_id))for(const e of rows('customer_retainers_and_prepayments').filter(e=>!r(e).parent_retainer_id))descriptions.push(`Retainer ${e.action==='delete'?'removed':e.action==='update'?'changed':'received'} - ${money(Math.abs(Number(r(e).starting_amount || r(e).current_amount)))}`);
 if(!descriptions.length) {
  const priority=['invoice_exceptions','duplicate_flags','invoice_revisions','audit_actions','audit_records','customer_payments_processed','timesheet_entries','customers','customer_information','customer_jobs'];
  const e=priority.map(t=>rows(t)[0]).find(Boolean) || events[0],row=r(e);
  if(e.entity==='invoice_exceptions')descriptions.push(`Bounced check - ${words[row.state] || row.state} on ${invoiceName(row,ctx)}${row.reason?' - '+row.reason:''}`);
  else if(e.entity==='duplicate_flags')descriptions.push(`Duplicate review - ${words[row.status] || row.status}${row.resolution_reason?' - '+row.resolution_reason:''}`);
  else if(e.entity==='audit_actions')descriptions.push(words[row.action] || 'Archived document opened');
  else if(e.entity==='audit_records')descriptions.push(`${TYPES[row.record_type] || 'Full evidence record'} printed`);
  else descriptions.push(`${label(e,ctx)} - ${e.reconstructed?'reconstructed':e.action==='insert'?'created':e.action==='delete'?'removed':'changed'}`);
 }
 return businessText([...new Set(descriptions)].join('; '));
}
const statementKinds=[
 ['customer_invoices','invoice balance','invoice balances'],
 ['customer_transactions','work item','work items'],
 ['customer_payments','payment','payments'],
 ['customer_writeoffs','write-off','write-offs'],
 ['customer_retainers_and_prepayments','retainer record','retainer records'],
 ['retainer_events','retainer adjustment','retainer adjustments']
,
 ['ar_obligations','original obligation','original obligations'],['payment_receipts','receipt','receipts'],['ar_applications','invoice application','invoice applications'],['client_credit_lots','client credit','client credits'],['client_credit_events','credit event','credit events'],['receipt_events','receipt action','receipt actions']];
function changeNumbers(numbers) {
 const ranges=[];
 for(let i=0;i<numbers.length;i++) {
  const start=numbers[i];let end=start;
  while(numbers[i+1]===end+1)end=numbers[++i];
  ranges.push(start===end?String(start):`${start}-${end}`);
 }
 return ranges.join(', ');
}
// Keep the itemized changes intact for full evidence. Only the client view
// groups newly archived copies, within one posting and one invoice/revision.
// Reversal additions are a separate posting, never attributed to finalization.
function clientChanges(entry,changes,ctx) {
 const groups=new Map(),rows=[];
 entry.events.forEach((e,i)=>{
  const change=changes[i],r=e.after_value || {},ids={covered_event_ids:[e.event_id],covered_change_numbers:[change.number],change_count:1};
  if(e.entity!=='invoice_statement_members' || (!e.reconstructed && e.action!=='insert') || r.invoice_id==null) {
   rows.push({...change,...ids});return;
  }
  const related=entity=>entry.events.filter(x=>x.entity===entity && String((x.after_value || {}).invoice_id)===String(r.invoice_id));
  const revision=r.revision ?? related('invoice_revisions')[0]?.after_value.revision;
  const key=JSON.stringify([r.account_id,r.invoice_id,revision,!!e.reconstructed]);
  let group=groups.get(key);
  if(!group) {
   const issue=related('invoice_issues')[0]?.after_value || rowFor(ctx,'invoice_issues',r.invoice_id);
   const name=invoiceName({...r,invoice_number:issue.invoice_number},ctx);
   const title=name==='invoice'?'Invoice (number not recorded)':`Invoice ${name}`;
   const action=e.reconstructed?'statement archive (reconstructed)':Number(revision)>0?`revision ${revision} archived (sent and locked)`:
    related('invoice_issues').length?'finalized (sent and locked)':
    related('invoice_history').some(x=>x.after_value.event==='exception_reversed')?'bounced check reversal archived (locked)':'statement archive (locked)';
   group={kind:'statement_archive',event_id:e.event_id,number:change.number,title:`${title} ${action}`,
    covered_event_ids:[],covered_change_numbers:[],change_count:0,item_counts:{},actors:[],reasons:[],reconstructed:!!e.reconstructed};
   groups.set(key,group);rows.push(group);
  }
  group.covered_event_ids.push(e.event_id);group.covered_change_numbers.push(change.number);group.change_count++;
  const kind=statementKinds.some(([key])=>key===r.table_name)?r.table_name:'other';
  group.item_counts[kind]=(group.item_counts[kind] || 0)+1;
  if(!group.actors.includes(change.actor))group.actors.push(change.actor);
  if(change.reason && !group.reasons.includes(change.reason))group.reasons.push(change.reason);
 });
 for(const group of groups.values()) {
  const kinds=[...statementKinds,['other','other statement item','other statement items']];
  const breakdown=kinds.filter(([key])=>group.item_counts[key]).map(([key,one,many])=>`${group.item_counts[key]} ${group.item_counts[key]===1?one:many}`).join(', ');
  group.text=`${group.title}: ${group.change_count} statement ${group.change_count===1?'item':'items'} archived - ${breakdown}. Covers ${group.change_count} ${group.reconstructed?'reconstructed':'captured'} ${group.change_count===1?'change':'changes'} (change ${group.change_count===1?'number':'numbers'} ${changeNumbers(group.covered_change_numbers)}). Itemized in the full evidence record.`;
  group.actor=group.actors.join(', ');group.reason=group.reasons.join('; ');
 }
 return rows;
}
function present(entries,referenceData) {
 const ctx=references(entries,referenceData);let sequence=0;
 return entries.map((entry,i)=>{
  for(const e of entry.events)prepareReference(ctx,e);
  const changes=entry.events.map(e=>detail(e,ctx,++sequence));
  return {...entry,presentation:{number:i+1,description:business(entry,ctx),actors:[...new Set(changes.map(c=>c.actor))],
   debit:money(entry.events.reduce((n,e)=>n+(e.debit || 0),0)),credit:money(entry.events.reduce((n,e)=>n+(e.credit || 0),0)),
   balance:money(entry.running_balance),retainer:money(entry.retainer_available),changes,client_changes:clientChanges(entry,changes,ctx)}};
 });
}
function coverage(entries) {
 const events=entries.flatMap(e=>e.presentation.changes);
 const client=entries.flatMap(e=>e.presentation.client_changes || e.presentation.changes);
 const summaries=client.filter(c=>c.kind==='statement_archive');
 const clientFields=client.reduce((n,c)=>n+(c.fields?.length || 0),0);
 return {postings:entries.length,changes:events.length,captured_changes:entries.filter(e=>!e.reconstructed).reduce((n,e)=>n+e.events.length,0),
  reconstructed_changes:entries.filter(e=>e.reconstructed).reduce((n,e)=>n+e.events.length,0),
  client_lines:client.length,archive_summaries:summaries.length,summarized_changes:summaries.reduce((n,c)=>n+c.change_count,0),
  client_human_fields:clientFields,client_supporting_fields:events.reduce((n,e)=>n+e.coverage.fields.length,0)-clientFields,
  fields:events.reduce((n,e)=>n+e.coverage.fields.length,0),human_fields:events.reduce((n,e)=>n+e.coverage.shown.length,0),supporting_fields:events.reduce((n,e)=>n+e.coverage.omitted.length,0)};
}
module.exports={TYPES,money,time,date,human,formatted,entities,descriptor,changesOf,present,coverage};
