'use strict';
// Reporting uses issued documents and source events. It never changes the ledger
// or reuses the AR total as revenue. All allocations are in integer cents.
const { finish, runBatches, mapRows, filterRows } = require('../../utils/cooperative');
const { billedHours } = require('../../utils/timeAmounts');
const context = require('../billingEntities/entity-context');
const { ruleError, parseReversalOf } = require('../payments/ledger-helpers');
const { openingAt } = require('../payments/legacy-obligations');
const { day, date, today, utcTimestamp, databaseRecordedThrough } = require('../payments/receipt-values');
const { billingDateToday } = require('../invoice/billingDate');
const round = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const cents = n => Math.round(Number(n || 0) * 100);
function standardValueCents(row, estimate, fallback, incrementMinutes) {
 if (row.standard_value_snapshot != null) return cents(row.standard_value_snapshot);
 // Migration 045 priced only timesheet estimates from minutes. Posted
 // transactions stored quantity × unit cost, even with a tracker duration.
 if (estimate?.table_name !== 'timesheet_entries' ||
     estimate.actual_duration_minutes == null || estimate.billing_rate_snapshot == null) {
  return cents(estimate?.standard_value_snapshot ?? fallback);
 }
 // Both the hours and the captured rate have four decimal places. Use
 // signed integer arithmetic for PostgreSQL's half-away-from-zero rounding.
 const hours = billedHours(estimate.actual_duration_minutes, incrementMinutes);
 const scaledHours = BigInt(Math.round(hours * 10000));
 const scaledRate = BigInt(Math.round(Number(estimate.billing_rate_snapshot) * 10000));
 const product = scaledHours * scaledRate;
 return Number((product + (product < 0n ? -500000n : 500000n)) / 1000000n);
}
// Time Allocation effort labor: actual minutes × hourly cost rate, in cents. Both
// are NUMERIC(…,4) values, so multiply them as scaled integers and round the line
// once, half away from zero. Other reports keep their labor calculation in prepare.
function laborCents(minutes, rate) {
 if (rate == null) return 0;
 const product = BigInt(Math.round(Number(minutes) * 10000)) * BigInt(Math.round(Number(rate) * 10000));
 // Cents = product / (10^8 scale × 60 minutes / 100 cents).
 return Number((product + (product < 0n ? -30000000n : 30000000n)) / 60000000n);
}
const sum = (rows, fn) => rows.reduce((n, r) => n + fn(r), 0);
const map = (rows, key) => new Map(rows.map(r => [String(r[key]), r]));
const id = n => n == null ? null : Number(n);
// PostgreSQL's historical timestamp-without-zone columns use DB wall time.
// Read JSON text to avoid the node driver's host-timezone reinterpretation.
const instant = value => Date.parse(typeof value === 'string' && /^\d{4}-\d\d-\d\d[T ]\d\d:\d\d:\d\d(?:\.\d+)?$/.test(value) ? value.replace(' ','T')+'Z' : value);
// Retainers have a recorded timestamp rather than a separate deposit date.
// Translate that UTC instant into the billing calendar, retaining any legacy
// date-only evidence as a date. Knowledge cutoffs still compare UTC instants.
const depositDay = value => typeof value==='string' && /^\d{4}-\d\d-\d\d$/.test(value) ? value : billingDateToday(new Date(instant(value)));
function options(input = {}) {
 const billingDay = today();
 const year = input.year == null || input.year === '' ? Number(billingDay.slice(0,4)) : Number(input.year);
 if (!Number.isInteger(year) || year < 1900 || year > 2100) throw ruleError('Year must be between 1900 and 2100.',400);
 const start = date(input.start || `${year}-01-01`, {future:true});
 const end = date(input.end || `${year}-12-31`, {future:true});
 const asOf = date(input.asOf || input.billingDate || (end < billingDay ? end : billingDay), {future:true});
 if (start > end) throw ruleError('Start date must be on or before end date.',400);
 const recordedThrough = utcTimestamp(input.recordedThrough || new Date().toISOString());
 const selected = input.entityId === 'all' ? null : input.entityId ?? context.current();
 if (selected != null && (!/^[1-9]\d*$/.test(String(selected)) || Number(selected)>2147483647)) throw ruleError('Select a valid business.',400);
 return {...input,year,start,end,asOf,recordedThrough,entityId:id(selected),excludeIds:(input.excludeIds || []).map(Number)};
}
const TABLES = {
 work:['customer_transactions','transaction_id'], trackers:['timesheet_entries','timesheet_entry_id'],
 invoices:['customer_invoices','customer_invoice_id'], issues:['invoice_issues','invoice_id'],
 payments:['customer_payments','payment_id'], writeoffs:['customer_writeoffs','writeoff_id'],
 retainers:['customer_retainers_and_prepayments','retainer_id'], retainerEvents:['retainer_events','event_id'],
 derivations:['ar_derivations','derivation_id'],
 transfers:['billing_credit_transfers','transfer_id'], obligations:['ar_obligations','obligation_id'],
 applications:['ar_applications','application_id'], receipts:['payment_receipts','receipt_id'],
 creditLots:['client_credit_lots','credit_id'], creditEvents:['client_credit_events','event_id'],
 receiptEvents:['receipt_events','event_id'], memos:['credit_memos','memo_id'], memoReversals:['credit_memo_reversals','reversal_id'],
 voids:['invoice_voids','void_id'], rebills:['rebill_links','link_id'], refunds:['client_refunds','refund_id'],
 occurrences:['recurring_charge_occurrences','occurrence_id'], estimates:['legacy_work_cost_estimates','estimate_id'],
 legacyScopes:['legacy_billing_scopes','scope_id'], attributions:['legacy_financial_entity_attributions','attribution_id'],
 customers:['customers','customer_id'], users:['users','user_id'], jobs:['customer_jobs','customer_job_id'],
 descriptions:['customer_general_work_descriptions','general_work_description_id'], jobTypes:['customer_job_types','job_type_id'],
 entities:['billing_entities','billing_entity_id']
};
// Issued work may overlay the current row even in a capacity or WIP report.
const postedWork = ['work','invoices','issues','occurrences','estimates','legacyScopes','attributions'];
const financial = Object.keys(TABLES).filter(name => name !== 'jobTypes');
const workReports = new Set(['wipAging','jobBudgets','taxSeasonCapacity']);
const allocationTables = [...postedWork,'trackers','users','customers','descriptions','rebills','memos','memoReversals','voids'];
const reportTables = {
 billingPerformance: financial,
 clientRates: financial.filter(name => !['users','entities'].includes(name)),
 timeAllocation: allocationTables,
 clientWork: [...allocationTables,'writeoffs','entities','jobs'],
 wipAging: [...postedWork,'trackers','customers','jobs','descriptions'],
 jobBudgets: [...postedWork,'jobs','jobTypes','customers'],
 taxSeasonCapacity: [...postedWork,'users']
};
const MUTABLE = new Set(['work','trackers','invoices','payments','writeoffs','retainers','occurrences']);
// Project before row_to_json to preserve PostgreSQL's date/numeric JSON types.
// Keep the key for rewind/entity resolution and created_at for the knowledge
// cutoff wherever it exists. Issued evidence still overlays the current work.
const PROJECTIONS={
 work:'transaction_id,customer_id,customer_job_id,customer_invoice_id,logged_for_user_id,general_work_description_id,transaction_date,transaction_type,quantity,unit_cost,total_transaction,is_transaction_billable,is_excess_to_subscription,billing_entity_id,source_timesheet_entry_id,actual_duration_minutes,duration_source,cost_rate_snapshot,cost_rate_source,cost_snapshot_at,standard_value_snapshot,created_at',
 trackers:'timesheet_entry_id,suggested_customer_id,matched_user_id,employee_name,date,entity,category,duration,is_processed,is_deleted,billing_entity_id,cost_rate_snapshot,cost_rate_source,cost_snapshot_at,standard_value_snapshot,created_at',
 invoices:'customer_invoice_id,parent_invoice_id,customer_id,billing_entity_id,invoice_number,invoice_date,invoice_file_location,beginning_balance,total_charges,total_write_offs,created_at',
 issues:'invoice_id,billing_entity_id,issued_at,payload',
 payments:'payment_id,customer_id,billing_entity_id,customer_invoice_id,retainer_id,payment_date,payment_amount,form_of_payment,note,created_at',
 writeoffs:'writeoff_id,customer_id,billing_entity_id,customer_invoice_id,writeoff_date,writeoff_amount,created_at',
 retainers:'retainer_id,parent_retainer_id,customer_id,billing_entity_id,starting_amount,form_of_payment,created_at',
 retainerEvents:'event_id,customer_id,billing_entity_id,root_retainer_id,kind,amount,balance_delta,event_date,created_at',
 transfers:'transfer_id,billing_entity_id,source_retainer_id,destination_retainer_id,amount,created_at',
 derivations:"derivation_id,billing_entity_id,as_of,manifest->'exactReductions' AS exact_reductions,created_at",
 obligations:'obligation_id,billing_entity_id,original_invoice_id,obligation_date,source_kind,source_key,amount,effective_date,created_at',
 applications:'application_id,customer_id,billing_entity_id,obligation_id,receipt_id,credit_id,amount,direction,reversal_of,source_kind,source_key,compatibility_payment_id,compatibility_writeoff_id,carrying_invoice_id,effective_date,reason,created_at',
 receipts:'receipt_id,customer_id,billing_entity_id,amount,receipt_date,source_kind,created_at',
 creditLots:'credit_id,origin_receipt_id,customer_id,billing_entity_id,amount,kind,source_key,effective_date,created_at',
 creditEvents:'event_id,billing_entity_id,credit_id,amount,direction,kind,reason,reversal_of,effective_date,created_at',
 receiptEvents:'event_id,customer_id,billing_entity_id,receipt_id,kind,effective_date,created_at',
 memos:'memo_id,customer_id,billing_entity_id,original_invoice_id,amount,effective_date,created_at',
 memoReversals:'reversal_id,customer_id,billing_entity_id,memo_id,amount,effective_date,created_at',
 voids:'void_id,customer_id,billing_entity_id,original_invoice_id,amount,effective_date,created_at',
 rebills:'link_id,billing_entity_id,original_invoice_id,replacement_invoice_id,lines,created_at',
 refunds:'refund_id,customer_id,billing_entity_id,amount,effective_date,created_at',
 occurrences:'occurrence_id,customer_id,billing_entity_id,transaction_id,state,period_start,period_end,created_at',
 estimates:'table_name,record_id,staff_id,source_timesheet_entry_id,cost_rate_snapshot,cost_rate_source,actual_duration_minutes,duration_source,billing_rate_snapshot,standard_value_snapshot,cost_snapshot_at',
 legacyScopes:'table_name,record_id,billing_entity_id,reporting_entity_id,reporting_basis,created_at',
 attributions:'table_name,record_id,billing_entity_id,created_at',
 jobs:'customer_job_id,account_id,customer_id,parent_job_id,job_type_id,billing_entity_id,agreed_job_amount,is_job_complete,created_at',
 customers:'customer_id,display_name,is_commercial_customer,is_customer_active,created_at',
 users:'user_id,display_name,is_user_active,created_at',
 descriptions:'general_work_description_id,general_work_description,created_at',
 jobTypes:'job_type_id,job_description,created_at',
 entities:'billing_entity_id,name,active,created_at'
};
const READ_ONLY = {isolationLevel:'repeatable read',readOnly:true};
async function load(db, accountId, input = {}, {periodEvents = false, heldTrackersOnly = false, reportName} = {}) {
 const o = options(input);
 if(o.entityId)await context.requireEntity(db,accountId,o.entityId,{active:false});
 return context.unscoped(async () => {
  const d={options:o,accountId:Number(accountId)};
  const names = reportName ? reportTables[reportName] : Object.keys(TABLES);
  for (const name of Object.keys(TABLES)) d[name] = [];
  const readTable = async (trx, name, knowledge, createdThrough) => {
   const [table,key]=TABLES[name];
   const bounds=['account_id=?'], bindings=[`public.${table}`,d.accountId];
   if(PROJECTIONS[name].split(',').includes('created_at')){
    bounds.push('(created_at IS NULL OR created_at <= ?)');
    bindings.push(createdThrough);
   }
   // Only issued parents through asOf supply frozen payloads. A rewind can
   // restore an older invoice date or a deleted parent from the audit trail.
   if(name==='issues' && !input.recordedThrough){
    bounds.push('invoice_id IN (SELECT customer_invoice_id FROM public.customer_invoices WHERE account_id=? AND invoice_date <= ?)');
    bindings.push(d.accountId,o.asOf);
   }
   // Refunds and receipt reversals are period flows. Packet snapshots serve
   // several reporting periods, so only a standalone report sets periodEvents.
   if(periodEvents && ['refunds','receiptEvents'].includes(name)){
    bounds.push('effective_date BETWEEN ? AND ?');
    bindings.push(o.start,o.end < o.asOf ? o.end : o.asOf);
   }
   if(['creditEvents','memoReversals','voids','writeoffs'].includes(name)){
    bounds.push(name==='writeoffs' ? 'writeoff_date <= ?' : 'effective_date <= ?');
    bindings.push(o.asOf);
   }
   if(name==='trackers' && heldTrackersOnly){
    bounds.push('is_processed IS NOT TRUE AND is_deleted IS NOT TRUE AND date <= ?');
    bindings.push(o.asOf);
   }
   if (reportName && (name === 'legacyScopes' || name === 'attributions')) {
    const attributedTables = names.filter(n => !['estimates','entities','legacyScopes','attributions'].includes(n)
     && (n !== 'jobs' || reportName === 'jobBudgets')).map(n => TABLES[n][0]);
    bounds.push('table_name = ANY(?::text[])');
    bindings.push(attributedTables);
   }
   let columns = PROJECTIONS[name];
   if (name === 'derivations') {
    // Only historical openings need the source rows frozen at conversion.
    columns += ',CASE WHEN as_of > ?::date THEN manifest END AS manifest';
    bindings.unshift(o.asOf);
   }
   if (reportName && name === 'jobs' && reportName !== 'jobBudgets') {
    // Only the job's existence and owner determine whether work is eligible.
    columns = 'customer_job_id,customer_id';
   }
   if (reportName && name === 'issues') {
    // Leave frozen work intact. None of the reports consume letterhead,
    // contact details or the other sections of the printable statement.
    const fields = workReports.has(reportName)
     ? ["'transactions',jsonb_build_object('allTransactionRecords',payload#>'{transactions,allTransactionRecords}')"]
     : ["'transactions',payload->'transactions'", "'legacy',payload->'legacy'", "'writeOffs',payload->'writeOffs'"];
    if (reportName==='billingPerformance' || reportName==='clientRates') fields.push("'payments',payload->'payments'");
    columns = `invoice_id,billing_entity_id,issued_at,jsonb_build_object(${fields.join(',')}) AS payload`;
   }
   let rows=(await trx.raw(`SELECT row_to_json(r) AS row FROM (SELECT ${columns} FROM ?? WHERE ${bounds.join(' AND ')}) r`,bindings)).rows.map(r=>r.row);
   if(input.recordedThrough && MUTABLE.has(name)) {
    // Rewind changed/deleted records to their first known value after the
    // requested knowledge boundary. A future insertion contributes nothing.
    const changes=(await trx.raw(`SELECT DISTINCT ON(entity_id) entity_id,before_value FROM public.audit_events WHERE account_id=? AND entity=? AND occurred_at>?::timestamptz ORDER BY entity_id,occurred_at,event_id`,[accountId,table,o.recordedThrough])).rows;
    const state=map(rows,key);
    for(const e of changes){if(e.before_value)state.set(e.entity_id,e.before_value);else state.delete(e.entity_id);}
    rows=[...state.values()];
   }
   d[name] = await runBatches(filterRows(rows, r => !r.created_at || instant(r.created_at) <= knowledge));
  };
  const read = async trx => {
   // Issuance is stamped by PostgreSQL. Use that clock for a live snapshot
   // so a slower application clock cannot hide an already committed statement.
   if (!input.recordedThrough) o.recordedThrough = await databaseRecordedThrough(trx);
   const knowledge=Date.parse(o.recordedThrough);
   // instant() compares whole milliseconds. Include every PostgreSQL microsecond
   // in the cutoff millisecond, for both UTC wall-time and zoned created_at columns.
   const createdThrough=new Date(knowledge).toISOString().replace('Z','999Z');
   // Keep every selected table in this snapshot on its owning connection.
   for (const name of names) await readTable(trx, name, knowledge, createdThrough);
   // Before-images contain historical tracker fields. Price only unsnapshotted
   // held estimates, using those fields with the trigger's current business rules.
   const legacyTrackerIds = new Set(d.estimates.filter(e => e.table_name === 'timesheet_entries').map(e => Number(e.record_id)));
   const held = d.trackers.filter(t => legacyTrackerIds.has(t.timesheet_entry_id) &&
    t.standard_value_snapshot == null && !t.is_processed && !t.is_deleted);
   if (held.length) {
    const { rows } = await trx.raw(`SELECT t.id, public.ds2_tracker_billing_increment(?,t.id,t.assigned,t.entity) AS increment_minutes
     FROM unnest(?::integer[],?::integer[],?::text[]) AS t(id,assigned,entity)`,
     [accountId, held.map(t => t.timesheet_entry_id), held.map(t => t.billing_entity_id), held.map(t => t.entity)]);
    const increments = map(rows, 'id');
    for (const tracker of held) {
     tracker.pricing_increment_minutes = increments.get(String(tracker.timesheet_entry_id)).increment_minutes;
    }
   }
   d.policy=(await trx.raw('SELECT to_jsonb(p) AS policy FROM public.invoice_lock_policy p')).rows[0]?.policy || {};
  };
  if (db.isTransaction) await read(db);
  else await db.transaction(read, READ_ONLY);
  return runBatches(prepareSteps(d, reportName));
 });
}
function allocate(amount, weights) {
 const total=sum(weights,w=>Math.max(0,w));
 if(!weights.length)return [];
 if(!total)return weights.map((_,i)=>i===0?amount:0);
 let left=amount;return weights.map((w,i)=>{const n=i===weights.length-1?left:Math.trunc(amount*Math.max(0,w)/total);left-=n;return n;});
}
function* prepareSteps(d, reportName) {
 const o=d.options, legacy=new Map(d.legacyScopes.map(r=>[`${r.table_name}/${r.record_id}`,r]));
 const attrs=new Map(d.attributions.map(r=>[`${r.table_name}/${r.record_id}`,r.billing_entity_id]));
 const estimates=new Map(d.estimates.map(r=>[`${r.table_name}/${r.record_id}`,r]));
 const customers=map(d.customers,'customer_id'), users=map(d.users,'user_id'), desc=map(d.descriptions,'general_work_description_id');
 const entityNames=map(d.entities,'billing_entity_id');
 const jobs=map(d.jobs,'customer_job_id'), recurringWork=new Set(d.occurrences.map(r=>r.transaction_id));
 const effective=(table,key,r)=>id(r.billing_entity_id ?? legacy.get(`${table}/${r[key]}`)?.billing_entity_id ?? attrs.get(`${table}/${r[key]}`));
 const entityName=e=>entityNames.get(String(e))?.name || 'Unattributed legacy work';
 d.entityName=entityName;
 const excluded = new Set(o.excludeIds);
 const visibleCustomer=c=>!excluded.has(Number(c));
 for(const [name,[table,key]] of Object.entries(TABLES)) {
  if(name==='jobs' && reportName && reportName!=='jobBudgets')continue;
  if(!['entities','legacyScopes','attributions','estimates','derivations'].includes(name))d[name]=yield* mapRows(d[name], r=>({...r,billing_entity_id:effective(table,key,r)}));
 }
 d.trackers=yield* mapRows(d.trackers, t=>{
  const scope=legacy.get(`timesheet_entries/${t.timesheet_entry_id}`);
  return {...t,worked_for_entity_id:scope?id(scope.reporting_entity_id):t.billing_entity_id,
   attribution_basis:scope?.reporting_basis || 'Recorded business'};
 });
 const invoiceMap=map(d.invoices,'customer_invoice_id');
 const rootFor=invoiceId=>{let r=invoiceMap.get(String(invoiceId)),seen=new Set();while(r?.parent_invoice_id && !seen.has(r.customer_invoice_id)){seen.add(r.customer_invoice_id);r=invoiceMap.get(String(r.parent_invoice_id));}return r;};
 d.rootFor=rootFor;
 const issueMap=map(d.issues,'invoice_id');
 d.documents=d.invoices.filter(i=>!i.parent_invoice_id && visibleCustomer(i.customer_id)).flatMap(i=>{
  const issue=issueMap.get(String(i.customer_invoice_id));
  const legacyIssued=i.invoice_file_location && instant(i.created_at)<instant(d.policy.legacy_before);
  if(!issue && !legacyIssued)return [];
  if(issue && instant(issue.issued_at)>Date.parse(o.recordedThrough))return [];
  if(day(i.invoice_date)>o.asOf)return [];
  const payload=issue?.payload || {};
  return [{id:i.customer_invoice_id,customer_id:i.customer_id,billing_entity_id:i.billing_entity_id,number:i.invoice_number,date:day(i.invoice_date),issued_at:issue?.issued_at || i.created_at,payload,legacy:!issue || !!payload.legacy,parent:i,work:[],gross:0,prebill:0,net:0,corrections:0,collected:0,writeoffs:0,standard:0,labor:0,estimated_count:0,unknown_count:0}];
 });
 const docs=map(d.documents,'id');
 // Freeze work from the original issue payload whenever present. Repeated
 // statement membership is evidence, not a second work or revenue event.
 const frozen=new Map();
 for(const doc of d.documents)for(const r of doc.payload.transactions?.allTransactionRecords || [])if(r.transaction_id && !frozen.has(String(r.transaction_id)))frozen.set(String(r.transaction_id),{...r,customer_invoice_id:doc.id});
 const sourceOf=r=>id(r.source_timesheet_entry_id || estimates.get(`customer_transactions/${r.transaction_id}`)?.source_timesheet_entry_id);
 const postedRow=current=>{
  const snapshot=frozen.get(String(current.transaction_id));
  return snapshot?{...current,...snapshot}:current;
 };
 const isTimeRow=r=>String(r.transaction_type).toLowerCase()==='time';
 const storedWork=map(d.work,'transaction_id');
 // A skipped recurring period contributes nothing. Occurrence state is rewound
 // with the work, so an earlier knowledge boundary still shows it as generated.
 const skippedWork=new Set(d.occurrences.filter(r=>r.state==='skipped').map(r=>r.transaction_id));
 // Select the canonical Time copy before customer, business and period filters.
 // Migration 045 can link several posted rows to the same source via estimates.
 const postedSources=new Set(),firstTimeBySource=new Map();
 for(const current of d.work){
  if(skippedWork.has(current.transaction_id))continue;
  const r=postedRow(current),source=sourceOf(r);
  if(source==null)continue;
  postedSources.add(source);
  if(isTimeRow(r)){
   const first=firstTimeBySource.get(source);
   firstTimeBySource.set(source,Math.min(first ?? Infinity,Number(r.transaction_id)));
  }
 }
 d.work=yield* mapRows(d.work.filter(r=>visibleCustomer(r.customer_id) && !skippedWork.has(r.transaction_id)), current=>{
  const r=postedRow(current);
  const est=estimates.get(`customer_transactions/${r.transaction_id}`),ls=legacy.get(`customer_transactions/${r.transaction_id}`);
  const isTime=isTimeRow(r);
  const job=jobs.get(String(r.customer_job_id));
  const eligible=current.billing_entity_id!=null && (recurringWork.has(r.transaction_id) || (job && job.customer_id===r.customer_id && desc.has(String(r.general_work_description_id))));
  const minutes=isTime?Number(r.actual_duration_minutes ?? est?.actual_duration_minutes ?? Number(r.quantity)*60):0;
  const rate=r.cost_snapshot_at?r.cost_rate_snapshot:est?.cost_rate_snapshot;
  const source=r.cost_snapshot_at?r.cost_rate_source:est?.cost_rate_source || 'unknown';
  const durationSource=r.duration_source || est?.duration_source || 'estimated from quantity';
  const workedFor=ls?id(ls.reporting_entity_id):id(current.billing_entity_id);
  const root=rootFor(r.customer_invoice_id),doc=docs.get(String(root?.customer_invoice_id));
  return {...r,eligible,billing_entity_id:current.billing_entity_id,worked_for_entity_id:workedFor,worked_for:entityName(workedFor),billed_by:doc?entityName(doc.billing_entity_id):null,billed_by_entity_id:doc?.billing_entity_id ?? null,
   attribution_basis:ls?.reporting_basis || 'Recorded business',customer:customers.get(String(r.customer_id))?.display_name || `Client ${r.customer_id}`,
   employee:users.get(String(r.logged_for_user_id))?.display_name || 'Unknown staff',staff_active:users.get(String(r.logged_for_user_id))?.is_user_active ?? false,
   work_description:desc.get(String(r.general_work_description_id))?.general_work_description || 'Uncategorized',date:day(r.transaction_date),isTime,minutes,hours:minutes/60,
   standard:standardValueCents(r,est,Number(r.quantity)*Number(r.unit_cost)),value:cents(r.total_transaction),
   cost_rate_snapshot:rate==null?null:Number(rate),cost_rate_source:source,cost_snapshot_at:r.cost_snapshot_at || est?.cost_snapshot_at || null,duration_source:durationSource,
   cost_status:!isTime?'not applicable':rate==null?'unknown':source==='estimated' || durationSource.includes('estimated')?'estimated':'recorded',
   labor:isTime && rate!=null?Math.round(minutes/60*Number(rate)*100):0,
   source_timesheet_entry_id:sourceOf(r),document:doc?.id ?? null};
 });
 if(reportName==='jobBudgets' || reportName==='taxSeasonCapacity')return d;
 const workMap=map(d.work,'transaction_id');
 const workByDocument=new Map();
 for(const w of d.work){if(!workByDocument.has(w.document))workByDocument.set(w.document,[]);workByDocument.get(w.document).push(w);}
 // Staff identity comes only from stored evidence: the matched employee, else the
 // employee a legacy estimate priced. Today's names never resolve it, because a
 // rename and a reused name would move captured cost to another person. user_id
 // can be the uploader and is never used.
 d.unpostedEffort=yield* mapRows(d.trackers.filter(t=>!t.is_deleted && !postedSources.has(id(t.timesheet_entry_id)) && visibleCustomer(t.suggested_customer_id)), t=>{
  const est=estimates.get(`timesheet_entries/${t.timesheet_entry_id}`);
  // A cost captured on the row itself replaces the estimate, and its identity.
  const estimatedStaff=t.cost_snapshot_at?null:est?.staff_id;
  const staffId=t.matched_user_id ?? estimatedStaff ?? null,user=users.get(String(staffId));
  const rate=t.cost_snapshot_at?t.cost_rate_snapshot:est?.cost_rate_snapshot,source=t.cost_rate_source || est?.cost_rate_source || 'unknown',minutes=Number(t.duration);
  return {...t,worked_for:entityName(t.worked_for_entity_id),date:day(t.date),minutes,hours:minutes/60,standard:standardValueCents(t,est,undefined,t.pricing_increment_minutes),cost_rate_source:source,
   staff_user_id:staffId,staff:user?.display_name || String(t.employee_name || '').trim() || 'Unknown staff',staff_active:user?.is_user_active ?? null,
   cost_rate_snapshot:rate==null?null:Number(rate),cost_status:rate==null?'unknown':source==='estimated'?'estimated':'recorded'};
 });
 // Held work in the existing reports is limited to unprocessed tracker rows.
 d.held=d.unpostedEffort.filter(t=>!t.is_processed);
 if(reportName==='wipAging')return d;
 d.postedEffort=d.work.filter(w=>w.isTime && (w.source_timesheet_entry_id==null || firstTimeBySource.get(w.source_timesheet_entry_id)===Number(w.transaction_id)));
 // A tracker posted as a flat Charge leaves held work, and a charge carries no
 // hours. Count that source once: the tracker's minutes and captured cost, under
 // the posted entry's client, date, work type, staff and billable flag. A source
 // that a Time entry carries, and a charge without a source, add nothing. These
 // rows feed effort only; d.work and every billing measure are unchanged.
 const trackerRows=map(d.trackers,'timesheet_entry_id'),counted=new Set(firstTimeBySource.keys());
 for(const w of d.work.filter(w=>!w.isTime && w.source_timesheet_entry_id).sort((a,b)=>a.transaction_id-b.transaction_id)){
  const source=id(w.source_timesheet_entry_id);
  if(counted.has(source))continue;
  counted.add(source);
  const key=String(w.transaction_id),posted=postedRow(storedWork.get(key));
  const tracker=trackerRows.get(String(source)),trackerEstimate=estimates.get(`timesheet_entries/${source}`);
  // Captured on the posted entry (copied from the source, or recaptured by a
  // staff correction), else on the source, else the legacy estimates.
  const cost=[posted,tracker].find(r=>r?.cost_snapshot_at) || trackerEstimate || estimates.get(`customer_transactions/${key}`);
  const minutes=Number(posted.actual_duration_minutes ?? tracker?.duration ?? trackerEstimate?.actual_duration_minutes ?? 0);
  const rate=cost?.cost_rate_snapshot ?? null;
  d.postedEffort.push({...w,minutes,hours:minutes/60,cost_rate_snapshot:rate==null?null:Number(rate),cost_status:rate==null?'unknown':cost.cost_rate_source==='estimated'?'estimated':'recorded'});
 }
 // Assign supporting effort once. Replacement documents reuse original work
 // identity; they never create extra hours or a second cost for the same work.
 // A replacement without line references inherits its original's resolved
 // work, so originals resolve first regardless of database row order.
 // Preserve source order for allocation (rounding ties depend on it). Only
 // visit occurrences on this document and covered work in their service dates.
 const occurrenceOrder = new Map(d.occurrences.map((p,i)=>[p,i]));
 const periodsByWork = Map.groupBy(d.occurrences, p => p.transaction_id);
 const workOrder = new Map(d.work.map((w,i)=>[w,i]));
 const coveredByCustomer = Map.groupBy(d.work.filter(w => w.isTime && !w.is_transaction_billable && !w.is_excess_to_subscription), w => w.customer_id);
 for (const [customer, work] of coveredByCustomer) {
  const byEntity = Map.groupBy(work, w => w.billing_entity_id);
  for (const rows of byEntity.values()) rows.sort((a,b) => a.date.localeCompare(b.date));
  coveredByCustomer.set(customer, byEntity);
  yield;
 }
 const resolved=new Set();
 const rebillByReplacement=map(d.rebills,'replacement_invoice_id');
 const resolve=doc=>{
  if(resolved.has(doc.id))return doc.work;
  resolved.add(doc.id);
  doc.work=[...(workByDocument.get(doc.id) || [])];
  const linked=rebillByReplacement.get(String(doc.id));
  if(linked){
   const refs=[...new Set((linked.lines || []).map(l=>id(l.originalTransactionId)).filter(Boolean))];
   const original=docs.get(String(linked.original_invoice_id));
   doc.work=refs.length?refs.map(i=>workMap.get(String(i))).filter(Boolean):(original?[...resolve(original)]:[]);
  }
  // Covered work can have no invoice link. Bind it to the unique generated
  // period (the occurrence's own client, business and inclusive service
  // dates), even when a rebill moved the fee to another business.
  const members = new Set(doc.work.map(w => w.transaction_id));
  const periods = [];
  for (const member of members) for (const period of periodsByWork.get(member) || []) periods.push(period);
  periods.sort((a,b) => occurrenceOrder.get(a) - occurrenceOrder.get(b));
  doc.covered=new Set();
  for(const p of periods){
   const fee=workMap.get(String(p.transaction_id)),customer=p.customer_id ?? fee?.customer_id ?? doc.customer_id,entity=p.billing_entity_id ?? fee?.billing_entity_id ?? doc.billing_entity_id;
   const rows = coveredByCustomer.get(customer)?.get(entity) || [];
   const start = day(p.period_start), end = day(p.period_end);
   let lo = 0, hi = rows.length;
   while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (rows[mid].date < start) lo = mid + 1;
    else hi = mid;
   }
   const additions = [];
   for (let i = lo; i < rows.length && rows[i].date <= end; i++) {
    const w = rows[i];
    doc.covered.add(w.transaction_id);
    if (!members.has(w.transaction_id)) {
     members.add(w.transaction_id);
     additions.push(w);
    }
   }
   additions.sort((a,b) => workOrder.get(a) - workOrder.get(b));
   for (const w of additions) doc.work.push(w);
  }
  return doc.work;
 };
 for(const doc of d.documents) {
  yield;
  resolve(doc);
  const payloadRows=doc.payload.transactions?.allTransactionRecords;
  const raw=payloadRows || doc.work;
  doc.gross=sum(raw.filter(w=>w.is_transaction_billable),w=>cents(w.total_transaction));
  // With showWriteOffs off, the engine folds every statement-level write-off (job
  // linked or general) into transactionsTotal, and so into the stored total_charges.
  // The folded amounts are the groups' jobWriteOffTotal; they are the concession,
  // not work, and are absent (zero) when write-offs are listed separately.
  const folded=sum(doc.payload.transactions?.transactionRecords || [],g=>cents(g.jobWriteOffTotal));
  // For a historical document with missing line evidence, retain its saved
  // charge total (less any concession folded into it) and disclose the
  // unavailable work/cost attribution.
  if(!raw.length)doc.gross=cents(doc.parent.total_charges)-folded;
  const preRows=doc.payload.writeOffs?.allWriteOffRecords || [];
  const pre=preRows.filter(w=>!w.customer_invoice_id);
  // Folded write-offs include the general ones that allWriteOffRecords omits, so
  // they are the complete concession whenever present. Otherwise the listed rows.
  doc.prebill=folded?-folded:pre.length?-sum(pre,w=>cents(w.writeoff_amount)):Math.max(0,doc.gross-cents(Number(doc.parent.total_charges || 0)+Number(doc.parent.total_write_offs || 0)));
  doc.net=doc.gross-doc.prebill;
  doc.fixed_fee=sum(doc.work.filter(w=>!w.isTime),w=>w.value);
  doc.recurring_fee=sum(doc.work.filter(w=>recurringWork.has(w.transaction_id)),w=>w.value);
 }
 d.billingEvents=d.documents.flatMap(doc=>[{date:doc.date,customer_id:doc.customer_id,billing_entity_id:doc.billing_entity_id,invoice_id:doc.id,gross:doc.gross,prebill:doc.prebill,memos:0,voids:0,net:doc.net,kind:'issued charges'}]);
 const memoById=map(d.memos,'memo_id');
 const effect=(r,amount,field,kind)=>{
  if(day(r.effective_date)>o.asOf || !visibleCustomer(r.customer_id))return;
  const invoiceId=r.original_invoice_id || memoById.get(String(r.memo_id))?.original_invoice_id;
  const doc=docs.get(String(invoiceId)); if(!doc)return;
  doc.corrections+=amount;
  d.billingEvents.push({date:day(r.effective_date),customer_id:r.customer_id,billing_entity_id:r.billing_entity_id,invoice_id:invoiceId,gross:0,prebill:0,memos:field==='memos'?amount:0,voids:field==='voids'?amount:0,net:-amount,kind});
 };
 for(const m of d.memos)effect(m,cents(m.amount),'memos','credit memo');
 for(const r of d.memoReversals)effect(r,-cents(r.amount),'memos','credit memo reversal');
 for(const v of d.voids)effect(v,cents(v.amount),'voids','voided new charges');
 d.writeoffEvents=d.writeoffs.filter(w=>visibleCustomer(w.customer_id)).map(w=>({date:day(w.writeoff_date),customer_id:w.customer_id,billing_entity_id:w.billing_entity_id,amount:-cents(w.writeoff_amount),invoice_id:rootFor(w.customer_invoice_id)?.customer_invoice_id,writeoff_id:w.writeoff_id,kind:w.customer_invoice_id?'bad debt write-off':'prebill concession'}));
 if(reportName==='clientWork')return d;
 const owner=new Map();
 const voided=new Set(d.voids.filter(v=>day(v.effective_date)<=o.asOf).map(v=>v.original_invoice_id));
 const live=[...d.documents].sort((a,b)=>a.date.localeCompare(b.date)||a.id-b.id).filter(doc=>!voided.has(doc.id));
 for(const doc of live)for(const w of doc.work)owner.set(w.transaction_id,doc.id);
 // Covered effort belongs to the surviving statement whose recurring service
 // period covered it, even when a later statement also lists that work.
 for(const doc of live)for(const t of doc.covered)owner.set(t,doc.id);
 for(const doc of d.documents){
  yield;
  doc.support=doc.work.filter(w=>owner.get(w.transaction_id)===doc.id);
  doc.covered_hours=sum(doc.support.filter(w=>w.isTime && !w.is_transaction_billable),w=>w.hours);
  // These are supporting-cohort measures. A voided document no longer owns
  // its work; its replacement must not count the original fee a second time.
  doc.fixed_fee=sum(doc.support.filter(w=>!w.isTime),w=>w.value);
  doc.recurring_fee=sum(doc.support.filter(w=>recurringWork.has(w.transaction_id)),w=>w.value);
  // Recurring fee value is allocated across covered work by standard value.
  // It is not added to that same denominator again.
  doc.weights=doc.support.map(w=>doc.covered_hours && recurringWork.has(w.transaction_id)?0:w.standard);
  doc.standard=sum(doc.weights,n=>n);
  doc.hours=sum(doc.support,w=>w.hours);doc.labor=sum(doc.support,w=>w.labor);
  doc.estimated_count=doc.support.filter(w=>w.cost_status==='estimated').length;
  doc.unknown_count=doc.support.filter(w=>w.cost_status==='unknown').length;
  if(doc.legacy && !doc.work.length && doc.net-doc.corrections>0)doc.unknown_count++;
  doc.estimated_labor=sum(doc.support.filter(w=>w.cost_status==='estimated'),w=>w.labor);
  doc.unknown_standard=sum(doc.support.filter(w=>w.cost_status==='unknown'),w=>w.standard);
  doc.net_after_corrections=doc.net-doc.corrections;
  const shares=allocate(doc.net_after_corrections,doc.weights);
  doc.attribution=doc.support.map((w,i)=>({work_id:w.transaction_id,worked_for_entity_id:w.worked_for_entity_id,worked_for:w.worked_for,billed_by_entity_id:doc.billing_entity_id,billed_by:entityName(doc.billing_entity_id),attribution_basis:w.attribution_basis,net_billed:shares[i]/100,hours:w.hours,labor_cost:w.cost_rate_snapshot==null && w.isTime?null:w.labor/100,cost_status:w.cost_status}));
  if(!doc.support.length && doc.net_after_corrections)doc.attribution.push({worked_for_entity_id:null,worked_for:'Unattributed legacy work',billed_by_entity_id:doc.billing_entity_id,billed_by:entityName(doc.billing_entity_id),attribution_basis:doc.legacy?'unattributed legacy work':'Charge only; no labor recorded',net_billed:doc.net_after_corrections/100,hours:0,labor_cost:null,cost_status:doc.legacy?'unknown':'not applicable'});
 }
 if(reportName!=='timeAllocation')yield* prepareCollections(d,docs,rootFor);
 return d;
}
function pendingPaymentRanges(payments,paymentCash){
 const peers=new Map();
 let offset=0;
 for(const p of payments.filter(p=>cents(p.payment_amount)<0).sort((a,b)=>a.payment_id-b.payment_id)){
  const amount=-cents(p.payment_amount);
  peers.set(String(p.payment_id),{start:offset,end:offset+amount,amount,cash:paymentCash.get(p.payment_id) || 0,retainer:!!p.retainer_id});
  offset+=amount;
 }
 return peers;
}
function sliceCash(peer,start,end){
 const cashAt=i=>Math.round((i-peer.start)*peer.cash/peer.amount);
 return cashAt(end)-cashAt(start);
}
// Initial credit funding for the issuance-day cash posting.
function pendingSurplusFunding(payments,paymentCash,{applications,lot}){
 const start=sum(applications,a=>cents(a.amount)),end=start+cents(lot.amount);
 let cash=0;
 for(const peer of pendingPaymentRanges(payments,paymentCash).values()){
  const from=Math.max(start,peer.start),to=Math.min(end,peer.end);
  if(to>from)cash+=sliceCash(peer,from,to);
 }
 return {cash};
}
// Intersect the requested range with the cents this payment still funds.
function* remainingSlices(start,end,withdrawals){
 const cuts=withdrawals.flatMap(w=>w.cuts).sort((a,b)=>a.start-b.start);
 for(const cut of cuts){
  if(cut.start>=end)break;
  if(start<cut.start)yield {start,end:cut.start};
  start=Math.max(start,cut.end);
 }
 if(start<end)yield {start,end};
}
// Each at-issue application keeps its own funding history through release into a
// rebill lot. A withdrawal changes which stamped payments back those balances.
function* fundPendingCredit(payments, paymentCash, surplus, obligations, rebillUses, applicationFunding, pendingPayments, adjustments, flag) {
 const {lot,applications,releases,uses,withdrawals}=surplus;
 const face=cents(lot.amount),posted=r=>instant(r.created_at ?? r.effective_date);
 const debtDate=a=>day(obligations.get(String(a.obligation_id))?.obligation_date ?? '9999-12-31');
 applications.sort((a,b)=>debtDate(a).localeCompare(debtDate(b)) || a.application_id-b.application_id);
 const releaseByApp=map(releases,'reversal_of');
 const pools=applications.map(app=>{
  const release=releaseByApp.get(String(app.application_id));
  return {amount:cents(app.amount),released:release?posted(release):Infinity,changes:[],
   uses:[app,...(release?[release]:[]),...(rebillUses.get(String(app.application_id)) || [])]};
 });
 const credit={amount:face,changes:[],uses};
 const peers=pendingPaymentRanges(payments,paymentCash);
 for(const id of peers.keys())pendingPayments.add(Number(id));
 const active=new Map();
 function project(event){
  // Keep exact ranges in the original payment stream, including the original
  // cumulative rounding of a partially cash-backed retainer.
  const slices=[];
  let withdrawn=0,unresolved=0,lastReleaseCutoff=-Infinity;
  const cutsByPayment=Map.groupBy([...active.values()],w=>w.paymentId);
  for(const w of active.values()){
   withdrawn+=w.amount;
   unresolved+=w.unresolved;
   if(w.amount>w.unresolved)lastReleaseCutoff=Math.max(lastReleaseCutoff,w.posted);
  }
  for(const [id,peer] of peers){
   for(const slice of remainingSlices(peer.start,peer.end,cutsByPayment.get(id) || []))
    slices.push({...slice,peer});
  }
  let next=0;
  function assign(pool){
   const amount=pool===credit?face-withdrawn:pool.amount;
   let cash=0,retainer=0,left=amount+(pool===credit?unresolved:0);
   while(left>0 && next<slices.length){
    const slice=slices[next],{peer,start,end}=slice,part=Math.min(left,end-start);
    cash+=sliceCash(peer,start,start+part);
    if(peer.retainer)retainer+=part;
    left-=part;
    slice.start+=part;
    if(slice.start===end)next++;
   }
   if(pool===credit && unresolved && amount+unresolved>0){
    cash=Math.round(cash*amount/(amount+unresolved));
    retainer=Math.round(retainer*amount/(amount+unresolved));
   }
   const balance={amount,cash,retainer};
   if(!event)pool.initial=balance;
   else if(amount!==pool.balance.amount || cash!==pool.balance.cash || retainer!==pool.balance.retainer)
    pool.changes.push({effective_date:event.effective_date,balance});
   pool.balance=balance;
  }
  // The ledger skips released debt. Its surplus takes the next payments and
  // the released applications inherit the tail that moved out of that lot.
  for(const pool of pools)if(pool.released>lastReleaseCutoff)assign(pool);
  assign(credit);
  for(const pool of pools)if(pool.released<=lastReleaseCutoff)assign(pool);
 }
 project();
 for(const row of withdrawals.sort((a,b)=>day(a.effective_date).localeCompare(day(b.effective_date)) || a.event_id-b.event_id)){
  yield;
  const paymentId=/legacy pending payment #(\d+)/.exec(row.reason)?.[1],amount=cents(row.amount);
  if(Number(row.direction)<0){
   const peer=peers.get(paymentId),when=posted(row);
   const debt=sum(pools,pool=>pool.released>when?pool.amount:0);
   let left=amount;
   const cuts=[];
   if(peer){
    const existing=[...active.values()].filter(w=>w.paymentId===paymentId);
    for(const {start,end} of remainingSlices(Math.max(peer.start,debt),Math.min(peer.end,debt+face),existing)){
     const part=Math.min(left,end-start);
     cuts.push({start,end:start+part});
     left-=part;
     if(!left)break;
    }
   }
   active.set(String(row.event_id),{paymentId,amount,posted:when,cuts,unresolved:left});
   if(left)flag(row);
  }else{
   const original=row.reversal_of ?? [...active].find(([,w])=>w.paymentId===paymentId && w.amount===amount)?.[0];
   active.delete(String(original));
  }
  project(row);
 }
 for(const pool of [...pools,credit]){
  yield* fundSurplusUses(pool,applicationFunding,adjustments,pool===credit);
 }
}
// Settle uses and reversals before repricing the applications standing at the
// end of each effective day. Earlier periods retain their posted funding.
function* fundSurplusUses(pool, applicationFunding, adjustments, surplus) {
 const standing=new Map(),available={...pool.initial};
 let balance=pool.initial;
 const postings=[...pool.uses.sort((a,b)=>a.application_id-b.application_id),...pool.changes];
 postings.sort((a,b)=>day(a.effective_date).localeCompare(day(b.effective_date)));
 function draw(amount){
  const used=Math.min(amount,available.amount);
  function part(field){
   if(used<=0)return 0;
   const remaining=Math.max(0,Math.min(available[field],available.amount));
   if(used===available.amount)return remaining;
   if(surplus)return Math.round(used*remaining/available.amount);
   // Rebill uses retain the cumulative rounding of the source application.
   const offset=balance.amount-available.amount;
   const through=n=>Math.round(n*balance[field]/balance.amount);
   return Math.min(remaining,Math.max(through(offset+used)-through(offset),remaining-(available.amount-used)));
  }
  const cash=part('cash'),retainer=part('retainer');
  available.amount-=amount;available.cash-=cash;available.retainer-=retainer;
  return {cash,retainer};
 }
 for(const row of postings){
  yield;
  if(row.balance){
   balance=row.balance;
   Object.assign(available,balance);
   for(const use of standing.values()){
    yield;
    const part=draw(cents(use.app.amount));
    const cash=part.cash-use.cash,retainer=part.retainer-use.retainer;
    if(cash || retainer)adjustments.push({app:use.app,date:day(row.effective_date),cash,retainer});
    Object.assign(use,part);
   }
  }else if(row.reversal_of){
   const original=standing.get(String(row.reversal_of));
   if(!original)continue;
   standing.delete(String(row.reversal_of));
   available.amount+=cents(row.amount);available.cash+=original.cash;available.retainer+=original.retainer;
   applicationFunding.set(String(row.application_id),{cash:-original.cash,retainer:-original.retainer,kind:original.kind});
  }else{
   const kind=surplus?'applied surplus from pending source payments':
    row.credit_id?'reapplied original funding after rebill':'pending source payments applied at issue';
   const part=draw(cents(row.amount)),key=String(row.application_id);
   standing.set(key,{app:row,...part,kind});
   applicationFunding.set(key,{...part,kind});
  }
 }
}
function* prepareCollections(d,docs,rootFor) {
 const o=d.options, excluded = new Set(o.excludeIds);
 const valid = r => !excluded.has(Number(r.customer_id));
 const payments=map(d.payments,'payment_id'),lots=map(d.creditLots,'credit_id'),apps=map(d.applications,'application_id'),obligations=map(d.obligations,'obligation_id');
 const retainerMap=map(d.retainers,'retainer_id');
 const retainerRoot=r=>{let x=retainerMap.get(String(r)),seen=new Set();while(x?.parent_retainer_id && !seen.has(x.retainer_id)){seen.add(x.retainer_id);x=retainerMap.get(String(x.parent_retainer_id));}return x;};
 const paymentCash=new Map(),funds=new Map(),funding=[];
 for(const r of d.retainers.filter(r=>!r.parent_retainer_id)) {
  if(String(r.form_of_payment).toLowerCase()!=='transfer')funding.push({time:instant(r.created_at),kind:'deposit',root:r.retainer_id,cash:Math.max(0,-cents(r.starting_amount)),amount:Math.max(0,-cents(r.starting_amount)),id:r.retainer_id});
 }
 for(const e of d.retainerEvents)funding.push({time:instant(e.created_at),kind:e.kind==='refund'?'refund':Number(e.balance_delta)<0?'adjustment_in':'adjustment_out',root:e.root_retainer_id,amount:cents(e.amount),id:Number(e.event_id)});
 for(const t of d.transfers)funding.push({time:instant(t.created_at),kind:'transfer',root:retainerRoot(t.source_retainer_id)?.retainer_id,destination:t.destination_retainer_id,amount:cents(t.amount),id:Number(t.transfer_id)});
 for(const p of d.payments.filter(p=>p.retainer_id))funding.push({time:instant(p.created_at),kind:cents(p.payment_amount)<0?'draw':'restore',root:retainerRoot(p.retainer_id)?.retainer_id,amount:Math.abs(cents(p.payment_amount)),id:p.payment_id,original:Number(/^\[reversal of payment #(\d+)\]/.exec(p.note || '')?.[1])});
 function take(root, amount) {
  const queue = funds.get(root);
  let left = amount, cash = 0;
  while (left && queue && queue.next < queue.lots.length) {
   const lot = queue.lots[queue.next], used = Math.min(left, lot.amount);
   const paid = lot.amount ? Math.min(lot.cash, Math.round(used * lot.cash / lot.amount)) : 0;
   lot.amount -= used;
   lot.cash -= paid;
   left -= used;
   cash += paid;
   if (!lot.amount) queue.next++;
  }
  return cash;
 }
 function add(root, amount, cash) {
  if (!funds.has(root)) funds.set(root, { next: 0, lots: [] });
  funds.get(root).lots.push({ amount, cash });
 }
 for(const e of funding.sort((a,b)=>a.time-b.time || a.id-b.id)){
  yield;
  if(e.kind==='deposit')add(e.root,e.amount,e.cash);
  else if(e.kind==='adjustment_in')add(e.root,e.amount,0);
  else if(e.kind==='restore'){
   // Restore the original funding mix, never turn a noncash adjustment into
   // cash. An untraceable historical restoration has no proven cash source.
   const original=payments.get(String(e.original)),originalAmount=Math.abs(cents(original?.payment_amount));
   const cash=originalAmount?Math.round(e.amount*Math.abs(paymentCash.get(e.original)||0)/originalAmount):0;
   add(e.root,e.amount,cash);paymentCash.set(e.id,-cash);
  }
  else {const cash=take(e.root,e.amount);if(e.kind==='draw')paymentCash.set(e.id,cash);if(e.kind==='transfer')add(e.destination,e.amount,cash);}
 }
 const manualReceipts=new Set(d.receipts.filter(r=>r.source_kind==='manual').map(r=>String(r.receipt_id)));
 const manualPayments=new Set(), linkedPayments=new Set();
 const receiptOf=a=>a?.receipt_id ?? lots.get(String(a?.credit_id))?.origin_receipt_id;
 const pendingInvoices = new Set();
 const surplusByInvoice=new Map();
 const surplusByCredit=new Map(),usesByCredit=new Map(),rebillUses=new Map();
 for(const lot of d.creditLots){
  const invoice=/^issue-pending-credit\/(\d+)$/.exec(lot.source_key)?.[1];
  if(invoice){
   pendingInvoices.add(invoice);
   const surplus={lot,applications:[],releases:[],stamped:[],uses:[],withdrawals:[]};
   surplusByInvoice.set(invoice,surplus);
   surplusByCredit.set(String(lot.credit_id),surplus);
   usesByCredit.set(String(lot.credit_id),surplus.uses);
  }else{
   const source=/^rebill\/\d+\/application\/(\d+)$/.exec(lot.source_key)?.[1];
   if(apps.get(source)?.source_kind==='legacy_pending_payment'){
    const uses=[];
    rebillUses.set(source,uses);
    usesByCredit.set(String(lot.credit_id),uses);
   }
  }
 }
 if(surplusByCredit.size)for(const event of d.creditEvents){
  if(['legacy_pending_reversal','legacy_pending_reversal_cancel'].includes(event.kind))
   surplusByCredit.get(String(event.credit_id))?.withdrawals.push(event);
 }
 for(const app of d.applications){
  yield;
  if (app.source_kind === 'legacy_pending_payment') {
   const match = /^issue-pending\/([^/]+)\//.exec(app.source_key);
   if (match){
    pendingInvoices.add(match[1]);
    surplusByInvoice.get(match[1])?.applications.push(app);
   }
  }
  const original=apps.get(String(app.reversal_of));
  if(original?.source_kind==='legacy_pending_payment'){
   const invoice=/^issue-pending\/(\d+)\//.exec(original.source_key)?.[1];
   surplusByInvoice.get(invoice)?.releases.push(app);
  }
  usesByCredit.get(String(app.credit_id ?? original?.credit_id))?.push(app);
  if(app.compatibility_payment_id)linkedPayments.add(app.compatibility_payment_id);
  // Compatibility sync names the NSF row in the signed reversal's reason.
  // Edits and rebills also reverse allocations on the same original payment.
  if(original?.compatibility_payment_id){
   const nsfId=/^Legacy payment reversal #(\d+)$/.exec(app.reason)?.[1];
   const nsf=payments.get(nsfId);
   if(nsf && parseReversalOf(nsf.note)?.paymentId===original.compatibility_payment_id)linkedPayments.add(nsf.payment_id);
  }
  const receipt=receiptOf(app) ?? receiptOf(original);
  if(app.compatibility_payment_id && manualReceipts.has(String(receipt)))manualPayments.add(String(app.compatibility_payment_id));
 }
 const manualPosting=p=>manualPayments.has(String(p.payment_id)) || (Number(p.payment_amount)>0 &&
  manualPayments.has(/^\[reversal of payment #(\d+)\]/.exec(p.note || '')?.[1]));
 const isCash=p=>!manualPosting(p) && !p.retainer_id && !['retainer','prepayment','receipt application','receipt credit'].includes(String(p.form_of_payment).toLowerCase());
 for(const p of d.payments){
  if(isCash(p))paymentCash.set(p.payment_id,-cents(p.payment_amount));
  if(cents(p.payment_amount)<0 && !linkedPayments.has(p.payment_id)){
   surplusByInvoice.get(String(p.customer_invoice_id))?.stamped.push(p);
  }
 }
 d.cashEvents=[];
 for(const r of d.receipts.filter(valid))if(r.source_kind==='manual')d.cashEvents.push({date:day(r.receipt_date),customer_id:r.customer_id,billing_entity_id:r.billing_entity_id,amount:cents(r.amount),kind:'cash received',source:`receipt/${r.receipt_id}`});
 // Derived receipt headers are evidence for these originals, never more cash.
 for(const p of d.payments.filter(valid))if(isCash(p))d.cashEvents.push({date:day(p.payment_date),customer_id:p.customer_id,billing_entity_id:p.billing_entity_id,amount:-cents(p.payment_amount),kind:cents(p.payment_amount)>0?'cash reversal':'cash received',source:`payment/${p.payment_id}`});
 for(const r of d.retainers.filter(r=>valid(r) && !r.parent_retainer_id && String(r.form_of_payment).toLowerCase()!=='transfer'))d.cashEvents.push({date:depositDay(r.created_at),customer_id:r.customer_id,billing_entity_id:r.billing_entity_id,amount:-cents(r.starting_amount),kind:'retainer deposit',source:`retainer/${r.retainer_id}`});
 const receipts=map(d.receipts,'receipt_id');
 for(const e of d.receiptEvents.filter(e=>valid(e) && ['reversed','cancelled'].includes(e.kind))){const r=receipts.get(String(e.receipt_id));if(r?.source_kind==='manual')d.cashEvents.push({date:day(e.effective_date),customer_id:e.customer_id,billing_entity_id:e.billing_entity_id,amount:-cents(r.amount),kind:'cash reversal',source:`receipt-event/${e.event_id}`});}
 d.collectionEvents=[];
 const pendingBudgets=new Map(),pendingPayments=new Set();
 const applicationFunding=new Map(),adjustments=[],creditUsed=new Map();
 for(const doc of d.documents){
  const rows=doc.payload.payments?.allPaymentRecords || doc.payload.payments?.paymentRecords;
  const surplus=surplusByInvoice.get(String(doc.id));
  // When the snapshot omits payment membership, use the exact invoice
  // stamp that pendingIssuance uses to reconstruct the payment slices.
  const eligible=surplus ? (rows?.filter(p=>!p.customer_invoice_id) ?? surplus.stamped)
   : (rows || []).filter(p=>!p.customer_invoice_id || !docs.has(String(rootFor(p.customer_invoice_id)?.customer_invoice_id)));
  if(rows && pendingInvoices.has(String(doc.id)))for(const p of eligible)pendingPayments.add(p.payment_id);
  if(surplus){
   const flag=row=>{
    if(valid(surplus.lot))d.collectionEvents.push({date:day(row.effective_date),customer_id:surplus.lot.customer_id,
     billing_entity_id:doc.billing_entity_id,invoice_id:doc.id,cash:0,retainer:0,noncash:0,amount:0,
     kind:`Unresolved funding for pending credit withdrawal #${row.event_id} (pro-rated)`});
   };
   yield* fundPendingCredit(eligible,paymentCash,surplus,obligations,rebillUses,applicationFunding,pendingPayments,adjustments,flag);
  }else if(eligible.length)pendingBudgets.set(doc.id,{cash:sum(eligible,p=>paymentCash.get(p.payment_id)||0),retainer:-sum(eligible.filter(p=>p.retainer_id),p=>cents(p.payment_amount)),total:-sum(eligible,p=>cents(p.payment_amount))});
 }
 function fundingFor(a,seen=new Set()){
  const key=String(a.application_id);if(applicationFunding.has(key))return applicationFunding.get(key);
  if(seen.has(key))return {cash:0,retainer:0,kind:'unresolved funding'};
  seen.add(key);const amount=cents(a.amount),source=a.reversal_of?apps.get(String(a.reversal_of)):null;
  let cash=0,retainer=0,kind='noncash application';
  const lot=lots.get(String(a.credit_id));
  if(source){
   const original=fundingFor(source,seen),ratio=amount/cents(source.amount);
   cash=-Math.round(original.cash*ratio);retainer=-Math.round(original.retainer*ratio);kind=original.kind;
   if(source.credit_id && creditUsed.has(String(source.credit_id)))creditUsed.set(String(source.credit_id),creditUsed.get(String(source.credit_id))-amount);
  }else if(a.source_kind==='legacy_reversal_cancellation'){kind='legacy NSF cancellation';}
  else if(a.receipt_id || lot?.kind==='held_receipt'){cash=amount;kind='receipt-backed application';}
  else if(a.compatibility_payment_id){
   const p=payments.get(String(a.compatibility_payment_id));
   if(p){const total=Math.abs(cents(p.payment_amount));cash=total?Math.round(amount*Math.abs(paymentCash.get(p.payment_id)||0)/total):0;retainer=p.retainer_id?amount:0;kind=p.retainer_id?'receipt-backed retainer draw':'legacy payment application';}
  }else if(a.source_kind==='legacy_pending_payment'){
   const budget=pendingBudgets.get(Number(String(a.source_key).split('/')[1]));
   if(budget?.total>0){cash=Math.round(amount*Math.max(0,Math.min(budget.cash,budget.total))/budget.total);retainer=Math.round(amount*Math.max(0,Math.min(budget.retainer,budget.total))/budget.total);kind='pending source payments applied at issue';}
  }else if(lot){
   // Void/rebill releases non-header funding as statement credit. Trace its
   // immutable source application, including multiple rebills, instead of
   // relabeling an actual cash retainer draw as a noncash concession.
   const released=/^rebill\/\d+\/application\/(\d+)$/.exec(lot.source_key || '');
   const original=released && apps.get(released[1]);
   if(original){
    const funding=fundingFor(original,seen),total=cents(original.amount),used=creditUsed.get(String(lot.credit_id)) || 0;
    cash=Math.round((used+amount)*funding.cash/total)-Math.round(used*funding.cash/total);
    retainer=Math.round((used+amount)*funding.retainer/total)-Math.round(used*funding.retainer/total);
    creditUsed.set(String(lot.credit_id),used+amount);kind='reapplied original funding after rebill';
   }
  }
  const result={cash,retainer,kind};applicationFunding.set(key,result);return result;
 }
 const exactReductions=new Map();
 for(const derivation of d.derivations || []){
  const splits=derivation.as_of && o.asOf<day(derivation.as_of)
   ? openingAt(derivation.manifest,o).exactReductions : derivation.exact_reductions;
  for(const split of splits || [])exactReductions.set(split.paymentId,split);
 }
 const reopenedByPayment=new Map();
 for(const obligation of d.obligations){
  yield;
  const match=/^legacy-payment-reversal\/(\d+)\/(?:legacy_reconstructed|legacy_unresolved)(?:\/(\d+))?$/.exec(obligation.source_key);
  if(!match)continue;
  const reversalId=Number(match[1]);
  const originalApplication=apps.get(match[2]);
  const target=obligations.get(String(originalApplication?.obligation_id)) || obligation;
  const unresolved=target.source_kind==='legacy_unresolved';
  if(!reopenedByPayment.has(reversalId))reopenedByPayment.set(reversalId,[]);
  reopenedByPayment.get(reversalId).push({amount:cents(obligation.amount),date:day(obligation.effective_date),
   invoiceId:unresolved?null:obligation.original_invoice_id,unresolved});
 }
 const allocatedWriteoffs=new Set(), mixedCarriers=new Map();
 for(const doc of d.documents){
  const opening=cents(doc.parent.beginning_balance);
  if(opening!==0)mixedCarriers.set(doc.id,{opening,charges:doc.net,events:[]});
 }
 for(const a of d.applications.filter(valid).sort((a,b)=>Number(a.application_id)-Number(b.application_id))){
  yield;
  const obligation=obligations.get(String(a.obligation_id)),amount=cents(a.amount)*Number(a.direction);
  const {cash,retainer,kind}=fundingFor(a);
  // An unresolved opening can name the oldest statement solely as evidence of age.
  const unresolved=obligation?.source_kind==='legacy_unresolved';
  const invoiceId=unresolved?null:obligation?.original_invoice_id;
  const date=day(a.effective_date),doc=docs.get(String(invoiceId));
  const original=apps.get(String(a.reversal_of)) || a;
  const writeoff=original.compatibility_writeoff_id!=null || original.source_kind==='legacy_writeoff';
  if(original.compatibility_writeoff_id!=null)allocatedWriteoffs.add(original.compatibility_writeoff_id);
  if(date<=o.asOf){
   if(doc){
    doc.collected+=cash;
    if(writeoff)doc.writeoffs+=amount;
    const own=mixedCarriers.get(doc.id);
    if(own)own.charges-=amount;
   }
   const carrier=mixedCarriers.get(a.carrying_invoice_id);
   if(carrier && invoiceId!=null && invoiceId!==a.carrying_invoice_id)carrier.opening-=amount;
  }
  const noncash=kind==='legacy NSF cancellation'?0:amount-cash;
  d.collectionEvents.push({date,customer_id:a.customer_id,billing_entity_id:a.billing_entity_id,invoice_id:invoiceId,cash,retainer,noncash,amount,kind,source:a.source_kind,application_id:a.application_id,
   unresolved,unattributed:doc?0:cash,unattributedWriteoff:!doc && writeoff?amount:0});
 }
 for(const {app,date,cash,retainer} of adjustments){
  if(!valid(app))continue;
  const obligation=obligations.get(String(app.obligation_id)),unresolved=obligation?.source_kind==='legacy_unresolved';
  const invoiceId=unresolved?null:obligation?.original_invoice_id,doc=docs.get(String(invoiceId));
  if(doc && date<=o.asOf)doc.collected+=cash;
  d.collectionEvents.push({date,customer_id:app.customer_id,billing_entity_id:app.billing_entity_id,
   invoice_id:invoiceId,application_id:app.application_id,source:app.source_kind,unresolved,
   amount:0,cash,retainer,noncash:-cash,unattributed:doc?0:cash,kind:'pending credit funding adjustment'});
 }
 for(const w of d.writeoffEvents){
  if(w.date>o.asOf || w.kind!=='bad debt write-off' || allocatedWriteoffs.has(w.writeoff_id))continue;
  const doc=docs.get(String(w.invoice_id));
  if(doc){
   doc.writeoffs+=w.amount;
   const mixed=mixedCarriers.get(doc.id);
   if(mixed)mixed.charges-=w.amount;
  }
 }
 for(const p of d.payments.filter(valid)){
  yield;
  if(manualPosting(p) || linkedPayments.has(p.payment_id) || pendingPayments.has(p.payment_id) || ['Receipt application','Receipt credit'].includes(p.form_of_payment))continue;
  const originalId=Number(p.payment_amount)>0?parseReversalOf(p.note)?.paymentId:null;
  const cash=paymentCash.get(p.payment_id)||0;
  if(pendingPayments.has(originalId)){
   // Issuance applied this check to debt and may have left excess as credit.
   // Only the obligations reopened by this NSF undo a collection.
   const face=cents(p.payment_amount);
   let restored=0;
   for(const {date,amount,invoiceId,unresolved} of reopenedByPayment.get(p.payment_id) || []){
    const pieceCash=Math.round((restored+amount)*cash/face)-Math.round(restored*cash/face);
    restored+=amount;
    const doc=docs.get(String(invoiceId));
    if(doc && date<=o.asOf)doc.collected+=pieceCash;
    d.collectionEvents.push({date,customer_id:p.customer_id,billing_entity_id:p.billing_entity_id,invoice_id:invoiceId,
     cash:pieceCash,noncash:-amount-pieceCash,amount:-amount,kind:'legacy pending payment reversal',
     source:p.retainer_id?'retainer_draw':'legacy_payment',payment_id:p.payment_id,unresolved,unattributed:doc?0:pieceCash});
   }
   continue;
  }
  if(!p.customer_invoice_id)continue;
  const original=payments.get(String(originalId));
  const split=exactReductions.get(originalId || p.payment_id);
  const doc=docs.get(String(split?.invoiceId ?? rootFor(original?.customer_invoice_id || p.customer_invoice_id)?.customer_invoice_id));
  if(!doc)continue;
  const mixed=mixedCarriers.get(doc.id);
  const event={date:day(p.payment_date)>doc.date?day(p.payment_date):doc.date,customer_id:p.customer_id,billing_entity_id:p.billing_entity_id,invoice_id:doc.id,cash,noncash:-cents(p.payment_amount)-cash,amount:-cents(p.payment_amount),kind:mixed?'legacy mixed carrier':'legacy exact invoice link',source:p.retainer_id?'retainer_draw':'legacy_payment',payment_id:p.payment_id};
  d.collectionEvents.push(event);
  if(event.date>o.asOf)continue;
  if(split){
   // A reconstructed opening can document only part of an independent check.
   // A retainer draw contributes its original cash fraction on that part.
   const face=Math.abs(cents((original || p).payment_amount));
   const applied=face?Math.round(Math.abs(cash)*Math.min(face,split.amountCents)/face)*Math.sign(cash):0;
   doc.collected+=applied;
   event.unattributed=cash-applied;
  }else if(mixed)mixed.events.push(event);
  else doc.collected+=cash;
 }
 for(const [invoiceId,mixed] of mixedCarriers){
  // Only the cumulative cash above the remaining carried balance can prove a
  // collection on new charges. Several checks share the same opening and face.
  const doc=docs.get(String(invoiceId));
  const provable=received=>Math.min(Math.max(0,mixed.charges),Math.max(0,received-Math.max(0,mixed.opening)));
  let received=0;
  for(const event of mixed.events.sort((a,b)=>a.date.localeCompare(b.date) || a.payment_id-b.payment_id)){
   yield;
   const before=provable(received);
   received+=event.cash;
   const applied=provable(received)-before;
   doc.collected+=applied;
   event.unattributed=event.cash-applied;
  }
 }
 d.refundEvents=[...d.refunds.map(r=>({date:day(r.effective_date),customer_id:r.customer_id,billing_entity_id:r.billing_entity_id,amount:cents(r.amount),kind:'client credit refund'})),...d.retainerEvents.filter(r=>r.kind==='refund').map(r=>({date:day(r.event_date),customer_id:r.customer_id,billing_entity_id:r.billing_entity_id,amount:cents(r.amount),kind:'retainer refund'}))].filter(valid);
 const changesByCredit = new Map();
 for (const event of d.creditEvents) {
  if (day(event.effective_date) <= o.asOf) changesByCredit.set(event.credit_id,
   (changesByCredit.get(event.credit_id) || 0) + cents(event.amount)*Number(event.direction));
 }
 d.heldCredits=d.creditLots.filter(l=>valid(l) && day(l.effective_date)<=o.asOf)
  .map(l=>({...l,available:cents(l.amount)+(changesByCredit.get(l.credit_id) || 0)}));
}
// These indexes belong only to this already prepared snapshot. They cannot be
// reused after a write or another request and do not alter accounting rules.
const customerIndex=Symbol('report customer index');
function rowsFor(d,name,customerId){
 if(customerId==null)return d[name];
 if(!d[customerIndex])d[customerIndex]={};
 if(!d[customerIndex][name]){
  const index=new Map();for(const r of d[name]){const key=Number(r.customer_id ?? r.suggested_customer_id);if(!index.has(key))index.set(key,[]);index.get(key).push(r);}d[customerIndex][name]=index;
 }
 return d[customerIndex][name].get(Number(customerId)) || [];
}
// Record the effective-date movements of the cash share of each root. Funding
// order follows prepareCollections (posting instant, then id), including when
// the payment or refund has a different effective date from its posting date.
function retainerCashPostings(d, post, paymentCash) {
 const retainers=map(d.retainers,'retainer_id'), payments=map(d.payments,'payment_id'), events=[], queues=new Map();
 function rootFor(id){
  const seen=new Set();
  let root=retainers.get(String(id));
  while(root?.parent_retainer_id && !seen.has(root.retainer_id)){
   seen.add(root.retainer_id);
   root=retainers.get(String(root.parent_retainer_id));
  }
  return root;
 }
 function event(row,id,date,root,kind,amount,destination){
  events.push({row,id,time:instant(row.created_at),date,root,kind,amount,destination});
 }
 for(const r of d.retainers)if(!r.parent_retainer_id && String(r.form_of_payment).toLowerCase()!=='transfer')
  event(r,r.retainer_id,depositDay(r.created_at),r,'deposit',Math.max(0,-cents(r.starting_amount)));
 for(const r of d.retainerEvents)
  event(r,Number(r.event_id),day(r.event_date),rootFor(r.root_retainer_id),r.kind==='refund'?'refund':Number(r.balance_delta)<0?'increase':'decrease',cents(r.amount));
 for(const t of d.transfers)
  event(t,Number(t.transfer_id),depositDay(t.created_at),rootFor(t.source_retainer_id),'transfer',cents(t.amount),rootFor(t.destination_retainer_id));
 for(const p of d.payments)if(p.retainer_id)
  event(p,p.payment_id,day(p.payment_date),rootFor(p.retainer_id),cents(p.payment_amount)<0?'draw':'restore',Math.abs(cents(p.payment_amount)));
 function add(root,amount,cash){
  if(!queues.has(root))queues.set(root,{lots:[],next:0});
  queues.get(root).lots.push({amount,cash});
 }
 function take(root,amount){
  const queue=queues.get(root);
  let cash=0;
  while(amount>0 && queue && queue.next<queue.lots.length){
   const lot=queue.lots[queue.next], used=Math.min(amount,lot.amount);
   const paid=lot.amount?Math.round(used*lot.cash/lot.amount):0;
   cash+=paid;amount-=used;lot.amount-=used;lot.cash-=paid;
   if(!lot.amount)queue.next++;
  }
  return cash;
 }
 for(const {row,root,kind,id,date,amount,destination} of events.sort((a,b)=>a.time-b.time || a.id-b.id)){
  let change=0;
  if(kind==='deposit' || kind==='increase' || kind==='restore'){
   if(kind==='deposit')change=amount;
   if(kind==='restore'){
    const original=payments.get(/^\[reversal of payment #(\d+)\]/.exec(row.note || '')?.[1]);
    const face=Math.abs(cents(original?.payment_amount));
    if(face)change=Math.round(amount*Math.abs(paymentCash.get(original.payment_id) || 0)/face);
   }
   add(root,amount,change);
  }else{
   change=-take(root,amount);
   if(kind==='transfer'){
    add(destination,amount,-change);
    post(destination,date,'unused_retainer_cash_movement',-change);
    post(destination,date,'net_transfers_out',change);
    post(root,date,'net_transfers_out',-change);
   }else if(kind==='decrease')post(root,date,'retainer_cash_removed_by_adjustment',-change);
   else if(kind==='refund')post(root,date,'retainer_noncash_refunds',amount+change);
  }
  post(root,date,'unused_retainer_cash_movement',change);
  if(kind==='draw' || kind==='restore'){
   paymentCash.set(id,-change);
   post(row,date,'unapplied_cash',-change);
   if(root && root.billing_entity_id!==row.billing_entity_id){
    // The cash share moves from the retainer owner to the collecting business on draw and back on restore.
    post(root,date,'net_transfers_out',-change);
    post(row,date,'net_transfers_out',change);
   }
  }
 }
}

// Build source postings once for all businesses and periods of this snapshot.
// The unapplied account accepts original payment funding and releases it only
// for a traced application or credit issuance. Unmatched ledger entries can
// therefore surface in difference.
function cashPostings(d){
 const postings=[], excluded=new Set(d.options.excludeIds);
 function post(row,date,leg,amount){
  if(row && amount && !excluded.has(Number(row.customer_id)))
   postings.push({customer_id:row.customer_id,billing_entity_id:row.billing_entity_id,date,leg,amount});
 }
 const paymentCash=new Map();
 retainerCashPostings(d,post,paymentCash);
 const manual=new Map(d.receipts.filter(r=>r.source_kind==='manual').map(r=>[String(r.receipt_id),{receipt:r,byDay:new Map()}]));
 function stageReceipt(id,date,amount){
  const account=manual.get(String(id));
  if(account)account.byDay.set(date,(account.byDay.get(date) || 0)+amount);
 }
 for(const {receipt:r} of manual.values())stageReceipt(r.receipt_id,day(r.receipt_date),cents(r.amount));
 for(const e of d.receiptEvents)if(['reversed','cancelled'].includes(e.kind)){
  const r=manual.get(String(e.receipt_id))?.receipt;
  if(r)stageReceipt(r.receipt_id,day(e.effective_date),-cents(r.amount));
 }
 for(const r of d.cashEvents){
  const payment=/^payment\/(\d+)$/.exec(r.source);
  if(payment){
   paymentCash.set(Number(payment[1]),r.amount);
   post(r,r.date,'unapplied_cash',r.amount);
  }
 }
 const apps=map(d.applications,'application_id'), lots=map(d.creditLots,'credit_id');
 const original=a=>apps.get(String(a?.reversal_of)) || a;
 const pendingInvoice=a=>/^issue-pending\/(\d+)\//.exec(a?.source_key)?.[1];
 const fromPayment=a=>a && !a.credit_id && (paymentCash.has(a.compatibility_payment_id) || pendingInvoice(a));
 const cashAtRelease=new Map(), pending=new Map(), stamped=new Map();
 const group=(index,key,row)=>{
  if(!index.has(key))index.set(key,[]);
  index.get(key).push(row);
 };
 for(const a of d.applications)if(pendingInvoice(a))group(pending,pendingInvoice(a),a);
 const linked=new Set(d.applications.map(a=>a.compatibility_payment_id));
 for(const p of d.payments)if(!linked.has(p.payment_id))group(stamped,String(p.customer_invoice_id),p);
 for(const r of d.collectionEvents){
  const a=apps.get(String(r.application_id)), source=original(a);
  const repriced=r.kind==='pending credit funding adjustment';
  if(a?.reversal_of && !repriced)cashAtRelease.set(a.reversal_of,-r.cash);
  // Repricing a standing use shifts backing between debt and statement
  // credit. Only the actual payment postings pass through unapplied cash.
  if(repriced && fromPayment(source))post(r,r.date,'statement_credit_noncash_movement',r.cash);
  else if(paymentCash.has(r.payment_id) || fromPayment(source))post(r,r.date,'unapplied_cash',-r.cash);
  if(source?.receipt_id && !source.credit_id)stageReceipt(source.receipt_id,r.date,-r.cash);
  if(lots.get(String(source?.credit_id))?.kind==='statement_credit')
   post(r,r.date,'statement_credit_noncash_movement',-r.noncash);
 }
 const docs=map(d.documents,'id');
 const receiptFor=lot=>lot.origin_receipt_id ?? /^receipt\/(\d+)/.exec(lot.source_key)?.[1];
 for(const lot of d.creditLots){
  const date=day(lot.effective_date), amount=cents(lot.amount);
  const released=apps.get(/^rebill\/\d+\/application\/(\d+)$/.exec(lot.source_key)?.[1]);
  let cash=cashAtRelease.get(released?.application_id) || 0;
  const invoice=/^issue-pending-credit\/(\d+)$/.exec(lot.source_key)?.[1];
  if(invoice){
   const rows=docs.get(invoice)?.payload.payments;
   const frozen=rows?.allPaymentRecords || rows?.paymentRecords;
   const peers=frozen?frozen.filter(p=>!p.customer_invoice_id):stamped.get(invoice) || [];
   cash=pendingSurplusFunding(peers,paymentCash,{applications:pending.get(invoice) || [],lot}).cash;
  }
  if(invoice || fromPayment(released))post(lot,date,'unapplied_cash',-cash);
  if(lot.kind==='held_receipt'){
   post(lot,date,'held_receipt_credit_movement',amount);
   if(lot.source_key?.startsWith('transfer/'))post(lot,date,'net_transfers_out',-amount);
   else stageReceipt(receiptFor(lot),date,-amount);
  }else if(lot.kind==='statement_credit'){
   post(lot,date,'statement_credit_movement',amount);
   post(lot,date,'statement_credit_noncash_movement',amount-cash);
  }
 }
 const creditEvents=map(d.creditEvents,'event_id'), payments=map(d.payments,'payment_id');
 for(const e of d.creditEvents){
  const lot=lots.get(String(e.credit_id)), date=day(e.effective_date), delta=cents(e.amount)*Number(e.direction);
  if(lot?.kind==='held_receipt'){
   post(lot,date,'held_receipt_credit_movement',delta);
   if(e.kind==='receipt_cancelled' && !lot.source_key?.startsWith('transfer/'))stageReceipt(receiptFor(lot),date,-delta);
   if(e.kind==='transfer' || creditEvents.get(String(e.reversal_of))?.kind==='transfer' ||
     (lot.source_key?.startsWith('transfer/') && e.kind==='receipt_cancelled'))
    post(lot,date,'net_transfers_out',-delta);
  }else if(lot?.kind==='statement_credit'){
   post(lot,date,'statement_credit_movement',delta);
   if(['memo_reversed','invoice_void'].includes(e.kind))post(lot,date,'statement_credit_noncash_movement',delta);
   if(['legacy_pending_reversal','legacy_pending_reversal_cancel'].includes(e.kind)){
    const p=payments.get(/legacy pending payment #(\d+)/.exec(e.reason)?.[1]), face=Math.abs(cents(p?.payment_amount));
    const cash=face?Math.sign(delta)*Math.round(Math.abs(delta*(paymentCash.get(p.payment_id)||0))/face):0;
    post(lot,date,'statement_credit_noncash_movement',delta-cash);
    post(lot,date,'unapplied_cash',-cash);
   }
  }
 }
 // Manual posting normally allocates the full header on its receipt date.
 // Count only positive unassigned balances of identifiable receipts. An
 // over-allocation remains a discrepancy instead of becoming negative cash.
 for(const {receipt,byDay} of manual.values()){
  let balance=0;
  for(const date of [...byDay.keys()].sort()){
   const before=balance;
   balance+=byDay.get(date);
   post(receipt,date,'unapplied_cash',Math.max(0,balance)-Math.max(0,before));
  }
 }
 return postings;
}
const cashPostingCache=new WeakMap();
function summarize(d, override={}) {
 const o={...d.options,...override},match=r=>(o.customerId==null || Number(r.customer_id)===Number(o.customerId)) && (o.entityId==null || Number(r.billing_entity_id)===Number(o.entityId));
 const worked=r=>(o.customerId==null || Number(r.customer_id ?? r.suggested_customer_id)===Number(o.customerId)) && (o.entityId==null || Number(r.worked_for_entity_id)===Number(o.entityId));
 const period=r=>r.date>=o.start && r.date<=o.end && r.date<=o.asOf;
 const rows=name=>rowsFor(d,name,o.customerId);
 const work=rows('work').filter(w=>worked(w) && period(w));
 const wip=rows('work').filter(w=>worked(w) && w.is_transaction_billable && !w.document && w.date<=o.asOf);
 const held=rows('held').filter(w=>worked(w) && w.date<=o.asOf);
 const events=rows('billingEvents').filter(r=>match(r) && period(r));
 const docs=rows('documents').filter(r=>match(r) && period(r));
 const collection=rows('collectionEvents').filter(r=>match(r) && period(r));
 const cash=rows('cashEvents').filter(r=>match(r) && period(r));
 const refund=rows('refundEvents').filter(r=>match(r) && period(r));
 const writeoffs=rows('writeoffEvents').filter(r=>match(r) && period(r));
 const net=sum(events,e=>e.net),cohortNet=sum(docs,r=>r.net_after_corrections),standard=sum(docs,r=>r.standard),labor=sum(docs,r=>r.labor),collected=sum(docs,r=>r.collected),badDebt=sum(docs,r=>r.writeoffs);
 const collectible=cohortNet-badDebt;
 const unknown=sum(docs,r=>r.unknown_count);
 const estimated=sum(docs,r=>r.estimated_count);
 const gross=sum(cash.filter(r=>r.amount>0),r=>r.amount), reversed=-sum(cash.filter(r=>r.amount<0),r=>r.amount);
 const returned=sum(refund,r=>r.amount), applied=sum(collection,r=>r.cash);
 if(!cashPostingCache.has(d.collectionEvents))cashPostingCache.set(d.collectionEvents,{postings:cashPostings(d)});
 const legs={held_receipt_credit_movement:0,statement_credit_movement:0,statement_credit_noncash_movement:0,
  unused_retainer_cash_movement:0,unapplied_cash:0,net_transfers_out:0,retainer_cash_removed_by_adjustment:0,retainer_noncash_refunds:0};
 let unusedRetainer=0;
 for(const r of rowsFor(cashPostingCache.get(d.collectionEvents),'postings',o.customerId)){
  if(!match(r) || r.date>o.asOf)continue;
  if(r.leg==='unused_retainer_cash_movement')unusedRetainer+=r.amount;
  if(period(r))legs[r.leg]+=r.amount;
 }
 const difference=gross-reversed-returned-applied-legs.held_receipt_credit_movement-legs.statement_credit_movement
  +legs.statement_credit_noncash_movement-legs.unused_retainer_cash_movement-legs.unapplied_cash
  -legs.net_transfers_out-legs.retainer_cash_removed_by_adjustment+legs.retainer_noncash_refunds;
 const reconciliation={gross_cash_received:gross,cash_reversed:reversed,cash_returned:returned,collected:applied,...legs,difference};
 return {
  work_entered_value:sum(work,w=>w.standard)/100,work_entered_hours:round(sum(work,w=>w.hours)),billable_work_value:sum(work.filter(w=>w.is_transaction_billable),w=>w.standard)/100,
  nonbillable_work_value:sum(work.filter(w=>!w.is_transaction_billable),w=>w.standard)/100,covered_hours:round(sum(work.filter(w=>!w.is_transaction_billable && !w.is_excess_to_subscription),w=>w.hours)),
  wip:sum(wip.filter(w=>w.eligible),w=>w.value)/100,held_work_value:(sum(held,w=>w.standard)+sum(wip.filter(w=>!w.eligible),w=>w.value))/100,held_work_hours:round(sum(held,w=>w.hours)),
  gross_billed:sum(events,r=>r.gross)/100,prebill_concessions:sum(events,r=>r.prebill)/100,credit_memos:sum(events,r=>r.memos)/100,voided_charges:sum(events,r=>r.voids)/100,net_billed:net/100,total_billed:net/100,
  collected:applied/100,noncash_applications:sum(collection,r=>r.noncash)/100,
  gross_cash_received:gross/100,cash_reversed:reversed/100,cash_returned:returned/100,
  unused_retainer_cash:unusedRetainer/100,unapplied_cash:legs.unapplied_cash/100,
  reconciliation:Object.fromEntries(Object.entries(reconciliation).map(([key,value])=>[key,value/100])),
  held_receipt_credit:sum(d.heldCredits.filter(r=>match(r) && r.kind==='held_receipt'),r=>r.available)/100,statement_credit:sum(d.heldCredits.filter(r=>match(r) && r.kind==='statement_credit'),r=>r.available)/100,
  writeoffs:sum(writeoffs.filter(r=>r.kind==='bad debt write-off'),r=>r.amount)/100,entered_prebill_concessions:sum(writeoffs.filter(r=>r.kind==='prebill concession'),r=>r.amount)/100,
  retainer_use:sum(collection,r=>r.retainer ?? (r.source==='retainer_draw'?r.amount:0))/100,
  cohort_net_billed:cohortNet/100,cohort_standard_value:standard/100,cohort_hours:round(sum(docs,r=>r.hours)),cohort_collected:collected/100,cohort_writeoffs:badDebt/100,
  billing_realization_pct:standard>0?round(cohortNet/standard*100):null,collection_realization_pct:collectible>0?round(collected/collectible*100):null,
  applied_receipts:collected/100,collectible_charges:collectible/100,unattributed:sum(collection,r=>r.unattributed || 0)/100,unattributed_writeoffs:sum(collection,r=>r.unattributedWriteoff || 0)/100,
  known_labor_cost:labor/100,labor_cost:unknown?null:labor/100,margin:unknown?null:(cohortNet-labor)/100,margin_pct:unknown || cohortNet<=0?null:round((cohortNet-labor)/cohortNet*100),
  cost_status:unknown?'unknown':estimated?'estimated':'recorded',estimated_cost_count:estimated,unknown_cost_count:unknown,estimated_labor_cost:sum(docs,r=>r.estimated_labor)/100,unknown_cost_standard_value:sum(docs,r=>r.unknown_standard)/100,
  recurring_fees:sum(docs,r=>r.recurring_fee)/100,fixed_fees:sum(docs,r=>r.fixed_fee)/100,entries:work.length,issued_statements:docs.length
 };
}
const DEFINITIONS={
 work_entered:'Actual hours and standard value by service date; excludes copied tracker rows. Held tracker work is separate.',
 wip:'Eligible billable work not yet on an issued statement at As of. Held/unresolved work is separate.',
 billed:'New charges on issued statements by statement issue date, less prebill concessions and effective credit memos/voids. Balance forward, drafts and applications are excluded.',
 collected:'Receipt-backed applications by effective date, net of reversals. Cash deposits, noncash adjustments and credit transfers are separate.',
 cohort:'Statements issued in the selected period, with corrections and applications through As of. Billing realization uses the same work; collection realization uses collectible cohort net charges after bad-debt write-offs.',
 margin:'Cohort net billed less actual-hours labor at captured rates. Unknown costs suppress margin; historical rate/quantity estimates are labeled. A staff rate change affects future records only.',
 attribution:'Work filters use worked for; revenue/cash filters use billed by. Historical tracker attribution never moves ledger balances. Unresolved legacy work is explicitly unattributed.',
 recurring:'Covered effort is assigned to its client/business service period. Fee attribution is proportional to the standard value of supporting work; fee and covered standard value are never both denominators.',
 knowledge:'Recorded through is a UTC knowledge boundary. Pre-audit changes cannot be reconstructed; legacy evidence is explicitly estimated.'
};
function* reportSteps(d) {
 const o=d.options;
 const docs=d.documents.filter(r=>(o.entityId==null || r.billing_entity_id===o.entityId) && r.date>=o.start && r.date<=o.end);
 return {version:2,period:{start:o.start,end:o.end,asOf:o.asOf,recordedThrough:o.recordedThrough,entityId:o.entityId,entity:o.entityId?d.entityName(o.entityId):'All businesses'},definitions:DEFINITIONS,
  totals:summarize(d),byEntity:yield* mapRows(d.entities.filter(e=>o.entityId==null || e.billing_entity_id===o.entityId), e=>({entity_id:e.billing_entity_id,name:e.name,active:e.active,...summarize(d,{entityId:e.billing_entity_id})})),
  unattributed_legacy_work:{value:sum(d.work.filter(w=>w.worked_for_entity_id==null && w.date>=o.start && w.date<=o.end && w.date<=o.asOf),w=>w.standard)/100,hours:round(sum(d.work.filter(w=>w.worked_for_entity_id==null && w.date>=o.start && w.date<=o.end && w.date<=o.asOf),w=>w.hours))},
  cohorts:yield* mapRows(docs, r=>({invoice_id:r.id,invoice_number:r.number,customer_id:r.customer_id,issue_date:r.date,billed_by:d.entityName(r.billing_entity_id),billing_entity_id:r.billing_entity_id,gross_billed:r.gross/100,prebill_concessions:r.prebill/100,corrections:r.corrections/100,net_billed:r.net_after_corrections/100,collected:r.collected/100,writeoffs:r.writeoffs/100,standard_value:r.standard/100,actual_hours:round(r.hours),labor_cost:r.unknown_count?null:r.labor/100,cost_status:r.unknown_count?'unknown':r.estimated_count?'estimated':'recorded',legacy:r.legacy})),
  attribution:docs.flatMap(r=>r.attribution.map(a=>({...a,invoice_id:r.id,invoice_number:r.number}))),
  work:yield* mapRows(d.work.filter(w=>(o.entityId==null || w.worked_for_entity_id===o.entityId) && w.date>=o.start && w.date<=o.end && w.date<=o.asOf), w=>({work_id:w.transaction_id,customer:w.customer,service_date:w.date,employee:w.employee,staff_active:w.staff_active,worked_for:w.worked_for,billed_by:w.billed_by,attribution_basis:w.attribution_basis,hours:round(w.hours),standard_value:w.standard/100,is_billable:w.is_transaction_billable,status:w.document?'Issued':!w.eligible?'Held':'Unissued',cost_rate:w.cost_rate_snapshot,cost_rate_source:w.cost_rate_source,cost_status:w.cost_status,labor_cost:w.cost_status==='unknown'?null:w.labor/100,duration_source:w.duration_source,cost_snapshot_at:w.cost_snapshot_at})),
  events:yield* reportEvents(d)
 };
}
// Billing events, then each receipt's applied row followed by its unattributed row, filtered and projected as they are
// appended; yields every 128 source rows so a pending cancellation is not stuck behind a whole pass.
function* reportEvents(d) {
 const o=d.options,events=[];
 const keep=e=>(o.entityId==null || e.billing_entity_id===o.entityId) && e.date>=o.start && e.date<=o.end && e.date<=o.asOf;
 const add=e=>{if(keep(e))events.push({date:e.date,kind:e.kind,amount:e.amount,invoice_id:e.invoice_id,billing_entity_id:e.billing_entity_id});};
 for(let i=0;i<d.billingEvents.length;i++){
  const e=d.billingEvents[i];
  add({...e,amount:e.net/100});
  if(i%128===127)yield;
 }
 for(let i=0;i<d.collectionEvents.length;i++){
  const e=d.collectionEvents[i];
  if(!e.unattributed)add({...e,amount:e.cash/100});
  else{
   const applied=e.cash-e.unattributed;
   const kind=e.unresolved?'receipt on unresolved legacy obligation':'unattributed applied receipts';
   if(applied)add({...e,amount:applied/100});
   add({...e,invoice_id:null,kind,amount:e.unattributed/100});
  }
  if(i%128===127)yield;
 }
 return events;
}
const report = d => finish(reportSteps(d));
const readReport = d => runBatches(reportSteps(d));
const prepare = (d, reportName) => finish(prepareSteps(d, reportName));
module.exports={load,prepare,summarize,report,readReport,options,round,sum,allocate,standardValueCents,laborCents,DEFINITIONS};
