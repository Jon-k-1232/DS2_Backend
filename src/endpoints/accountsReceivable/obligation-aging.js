'use strict';
const context=require('../billingEntities/entity-context');
const {cutoffs,day}=require('../payments/receipt-values');
const {availableHeldCents}=require('../payments/receipt-exceptions');
const bucketFields=['bucket_0_30','bucket_31_60','bucket_61_90','bucket_over_90','bucket_unknown'];
const age=(date,asOf)=>date?Math.floor((Date.parse(asOf)-Date.parse(day(date)))/86400000):null;
// Issued statement credit has already lowered the billed total, so it lowers the buckets too: oldest obligation first, unknown age last.
// The buckets then add up to the total. Credit beyond the open debt leaves every bucket at zero (the total is negative: no payment due).
function buckets(obligations,asOf,creditCents=0){
 const out=Object.fromEntries(bucketFields.map(k=>[k,0]));let oldest=null,oldestDate=null,credit=Math.max(0,creditCents || 0);
 const open=obligations.filter(o=>o.openCents>0).map(o=>({o,days:age(o.obligation_date,asOf)}))
  .sort((a,b)=>a.days==null?(b.days==null?0:1):b.days==null?-1:b.days-a.days);
 for(const {o,days} of open){const credited=Math.min(credit,o.openCents),openCents=o.openCents-credited;credit-=credited;if(openCents<=0)continue;
  const key=days==null?'bucket_unknown':days<=30?'bucket_0_30':days<=60?'bucket_31_60':days<=90?'bucket_61_90':'bucket_over_90';out[key]+=openCents;
  if(days!=null && (oldest==null || days>oldest)){oldest=days;oldestDate=day(o.obligation_date);}
 }
 return {...Object.fromEntries(Object.entries(out).map(([k,n])=>[k,n/100])),oldest_days:oldest,oldest_open_charge_days:oldest,oldest_open_charge_date:oldestDate};
}
const readOnly = { isolationLevel: 'repeatable read', readOnly: true };

async function readEntityRows(trx, accountId, entity, customers, customerIds, cutoff, historical, readStatementDetails) {
 const entityId = entity.billing_entity_id;
 const states = await require('../payments/receipt-balances').readMany(trx, {
  accountId: Number(accountId), entityId, customerIds
 }, cutoff);
 const rows = [];
 for (const customer of customers) {
  const state = states[customer.customer_id];
  const credits = state.credits || [];
  // Spendable credit only: a lot held for a check flagged as bounced is not available to anyone (same rule as the statement engine).
  const held = availableHeldCents(credits);
  const flag = state.ledgerInconsistent;
  if (!flag && !state.billedCents && !held && !state.obligations.some(o => o.openCents > 0)) continue;
  const issued = state.derived
   ? credits.filter(lot => lot.kind === 'statement_credit').reduce((n, lot) => n + lot.availableCents, 0)
   : state.legacy.statementCreditCents;
  rows.push({
   customer_id: customer.customer_id, display_name: customer.display_name, business_name: customer.business_name,
   customer_name: customer.customer_name, is_customer_active: customer.is_customer_active,
   billing_entity_id: entityId, billing_entity_name: entity.name, entity_key: `${customer.customer_id}:${entityId}`,
   ...buckets(state.obligations, cutoff.asOf, issued), total_outstanding: state.billedCents / 100,
   gross_obligations: state.obligations.reduce((n, o) => n + o.openCents, 0) / 100,
   statement_credit: issued / 100, unapplied_credit: held / 100, reconstructed: !state.derived || state.reconstructed,
   aging_basis: state.derived && !state.reconstructed ? 'Original obligation dates' : 'Reconstructed legacy opening; FIFO estimate with unresolved ages identified',
   ...(flag ? { ledger_inconsistent: { code: flag.code, invoiceNumbers: flag.invoiceNumbers } } : {}),
   ...cutoff
  });
 }
 if (!rows.length) return rows;
 const details = await readStatementDetails(trx, accountId, {
  customerIds: rows.map(r => r.customer_id), entity, cutoff, historical
 });
 const byCustomer = new Map(details.rows.map(r => [r.customer_id, r]));
 return rows.map(row => ({ ...byCustomer.get(row.customer_id), ...row }));
}

async function readBusinesses(db, main, entities, read) {
 const results = [];
 const pending = entities.entries();
 async function drain(trx) {
  for (const [index, entity] of pending) {
   results[index] = await context.run(entity.billing_entity_id, () => read(trx, entity));
  }
 }
 const pool = db.client && db.client.pool;
 const spare = () => Math.max(0, pool.max - pool.numUsed() - pool.numPendingAcquires());
 if (entities.length < 2 || db.isTransaction || !pool || !spare()) {
  await drain(main);
 } else {
  const { rows: [{ snapshot }] } = await main.raw('SELECT pg_export_snapshot() AS snapshot');
  if (!/^[0-9a-f]+-[0-9a-f]+-[0-9]+$/i.test(snapshot)) throw new Error('Invalid PostgreSQL snapshot ID');
  const helpers = Math.min(3, entities.length - 1, spare());
  const readers = [drain(main)];
  for (let i = 0; i < helpers; i++) {
   readers.push(db.transaction(async trx => {
    await trx.raw(`SET TRANSACTION SNAPSHOT '${snapshot}'`);
    await drain(trx);
   }, readOnly));
  }
  // The exported snapshot must live until every importing transaction has settled.
  const settled = await Promise.allSettled(readers);
  const failure = settled.find(r => r.status === 'rejected');
  if (failure) throw failure.reason;
 }
 // A stable sort preserves input order when both keys are null.
 return results.flat();
}

async function getAging(db, accountId, options = {}, readStatementDetails) {
 cutoffs(options);
 const selected = context.current();
 return db.transaction(async trx => {
  await trx.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
  const cutoff = await require('../payments/receipt-values').databaseCutoffs(trx, options);
  const entities = (await context.entities(trx, accountId)).filter(e => !selected || e.billing_entity_id === selected);
  const excluded = new Set((options.excludeIds || []).map(Number));
  const customers = (await trx('public.customers').where({ account_id: accountId })).filter(c => !excluded.has(c.customer_id));
  const customerIds = customers.map(c => c.customer_id);
  const historical = !!(options.asOf || options.recordedThrough);
  const rows = await readBusinesses(db, trx, entities, (reader, entity) =>
   readEntityRows(reader, accountId, entity, customers, customerIds, cutoff, historical, readStatementDetails));
  const search=String(options.search || '').trim().toLowerCase(),filterKey={30:'bucket_0_30',60:'bucket_31_60',90:'bucket_61_90',over_90:'bucket_over_90',unknown:'bucket_unknown'}[options.filter];
  const filtered=rows.filter(r=>(!filterKey || r[filterKey]>0) && (!search || ['display_name','business_name','customer_name','customer_id'].some(k=>String(r[k] || '').toLowerCase().includes(search))));
  const key=options.sort || 'oldest_days',direction=options.direction==='asc'?1:-1;
  // Dates arrive as Date objects (compare by time, not by their printed text); rows with no key still end in client-then-business order.
  const sortValue=value=>value instanceof Date?value.getTime():value;
  filtered.sort((a,b)=>{const x=sortValue(a[key]),y=sortValue(b[key]),ties=a.customer_id-b.customer_id || a.billing_entity_id-b.billing_entity_id;if(x==null)return y==null?ties:1;if(y==null)return -1;return direction*(typeof x==='number'?x-y:String(x).localeCompare(String(y))) || ties;});
  const entityTotals = Object.fromEntries(entities.map(e => [e.billing_entity_id, 0]));
  for (const row of filtered) entityTotals[row.billing_entity_id] += row.total_outstanding;
  for (const entity of entities) {
   const id = entity.billing_entity_id;
   entityTotals[id] = Math.round(entityTotals[id] * 100) / 100;
  }
  return {rows:filtered.slice(options.offset || 0,(options.offset || 0)+(options.limit || 50)),totalCount:filtered.length,entityTotals,...cutoff};
 });
}
module.exports={buckets,getAging};
