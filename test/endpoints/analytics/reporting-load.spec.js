'use strict';

const knex = require('knex');
const model = require('../../../src/endpoints/analytics/reporting-model');
const service = require('../../../src/endpoints/analytics/analytics-service');
const {performanceCsv} = require('../../../src/endpoints/analytics/reporting-export');

const cutoff = {year:2025, asOf:'2025-12-31', recordedThrough:'2025-12-31T23:59:59Z'};
const snapshot = '000003A1-00000F27-1';
const importSql = `SET TRANSACTION SNAPSHOT '${snapshot}'`;
const beginSql = 'BEGIN TRANSACTION ISOLATION LEVEL repeatable read READ ONLY;';
const tableRead = /FROM \(SELECT (.+) FROM "public"\."(\w+)" WHERE account_id=\$1(?: AND .+)?\) r$/s;

// Exercise Knex's actual transaction callbacks, pool and audit-context query
// hooks. Only the PG connections are fakes. No server or sockets are involved.
function mockDatabase(respond, max = 6) {
 const db = knex({client:'pg', connection:{}, pool:{min:0, max}});
 const calls = [];
 let connections = 0;
 db.client.acquireRawConnection = async () => {
  const connection = ++connections;
  let busy = false;
  return {
   end: done => done(),
   query({text:sql, values}, done) {
    if (busy) throw new Error('Overlapping queries on one connection');
    busy = true;
    calls.push({connection, sql, values});
    setImmediate(() => {
     busy = false;
     try {
      let rows = [];
      if (sql.includes('pg_export_snapshot()')) rows = [{snapshot}];
      else if (respond) rows = respond(sql, values, connection) || [];
      done(null, {command:sql.split(' ')[0].toUpperCase(), rows});
     } catch (error) { done(error); }
    });
   }
  };
 };
 return {db, calls};
}

describe('analytics snapshot loader', () => {
 let db, calls;
 function setup(respond, max) { ({db, calls} = mockDatabase(respond, max)); }
 afterEach(async () => { if (db) await db.destroy(); });

 it('exports once, imports before any helper query and releases every connection', async () => {
  setup();
  await model.load(db, 17);
  const exports = calls.filter(c => c.sql.includes('pg_export_snapshot()'));
  expect(exports).to.have.length(1);
  const main = exports[0].connection;
  const connections = new Set(calls.map(c => c.connection));
  expect(connections.size).to.equal(4);
  for (const id of connections) {
   const queries = calls.filter(c => c.connection === id).map(c => c.sql);
   expect(queries[0]).to.equal(beginSql);
   if (id !== main) expect(queries[1]).to.equal(importSql);
   expect(queries.filter(sql => tableRead.test(sql))).not.to.be.empty;
   expect(queries.at(-1)).to.equal('COMMIT;');
  }
  const reads = calls.filter(c => tableRead.test(c.sql));
  expect(reads).to.have.length(30);
  expect(new Set(reads.map(c => c.sql.match(tableRead)[2])).size).to.equal(30);
  for (const c of reads) expect(c.values[0]).to.equal(17);
  expect(reads.find(c => c.sql.match(tableRead)[2] === 'invoice_issues').sql).to.include('invoice_date <= $3');
  expect(calls.at(-1).connection).to.equal(main);
  expect(db.client.pool.numUsed()).to.equal(0);
 });

 it('bounds standalone flows and held trackers while retaining packet history', async () => {
  setup();
  const input={...cutoff,start:'2025-05-01',end:'2026-01-01',recordedThrough:'2025-12-31T23:59:59.123456Z'};
  const read=table=>calls.find(c=>c.sql.match(tableRead)?.[2]===table);
  await service.getWipAging(db,1,input);
  expect(read('client_refunds')).to.be.undefined;
  expect(read('ar_applications')).to.be.undefined;
  expect(read('timesheet_entries').sql).to.include('date <= $3');
  calls.length=0;
  await service.getBillingPerformance(db,1,input);
  expect(read('customer_job_types')).to.be.undefined;
  expect(read('client_refunds').values).to.deep.equal([1,'2025-12-31T23:59:59.123999Z',input.start,input.asOf]);
  expect(read('client_refunds').sql).to.include('effective_date BETWEEN $3 AND $4');
  expect(read('timesheet_entries').sql).to.include('date <= $3');
  expect(read('invoice_issues').sql).not.to.include('invoice_date <=');
  expect(read('customer_transactions').sql).not.to.include('transaction_date <');
  calls.length=0;
  await model.load(db,1,input);
  expect(read('timesheet_entries').sql).not.to.include('date <= $3');
  expect(read('client_refunds').sql).not.to.include('BETWEEN');
 });

 it('uses the caller transaction sequentially and leaves it open for the packet', async () => {
  setup();
  await db.transaction(async trx => {
   await model.load(trx, 1);
   expect(calls.filter(c => tableRead.test(c.sql))).to.have.length(30);
   expect(calls.some(c => /pg_export_snapshot|^SET TRANSACTION|^COMMIT|^ROLLBACK/i.test(c.sql))).to.be.false;
   expect(db.client.pool.numUsed()).to.equal(1);
   expect(new Set(calls.map(c => c.connection)).size).to.equal(1);
  });
  expect(db.client.pool.numUsed()).to.equal(0);
 });

 it('finishes on the exporter alone when the pool has no spare connection', async () => {
  setup(undefined, 1);
  await model.load(db, 1);
  expect(calls.filter(c => tableRead.test(c.sql))).to.have.length(30);
  expect(new Set(calls.map(c => c.connection)).size).to.equal(1);
  expect(db.client.pool.numUsed()).to.equal(0);
 });

 for (const failure of ['snapshot import','helper table','exporter table']) {
  it(`settles all readers and releases the pool on a failed ${failure}`, async () => {
   setup((sql, values, id) => {
    if ((failure === 'snapshot import' && id === 2 && sql === importSql) ||
        (failure === 'helper table' && id === 2 && tableRead.test(sql)) ||
        (failure === 'exporter table' && id === 1 && tableRead.test(sql))) {
     throw new Error(failure);
    }
   });
   let error;
   try { await model.load(db, 1); } catch (err) { error = err; }
   expect(error).to.be.instanceOf(Error);
   expect(error.message).to.include(failure);
   expect(calls.at(-1)).to.include({connection:1, sql:'ROLLBACK'});
   for (const id of new Set(calls.map(c => c.connection))) {
    expect(calls.filter(c => c.connection === id).at(-1).sql).to.match(/^(COMMIT;|ROLLBACK)$/);
   }
   expect(db.client.pool.numUsed()).to.equal(0);
   expect(db.client.pool.numPendingAcquires()).to.equal(0);
  });
 }

 it('matches full-row reports, service results and CSV after projection and historical rewind', async () => {
  const base = {customer_id:4, billing_entity_id:2, created_at:'2025-01-01'};
  const work = {...base, transaction_id:7, customer_invoice_id:5, customer_job_id:9,
   logged_for_user_id:10, general_work_description_id:6, transaction_date:'2025-02-10',
   transaction_type:'Time', quantity:2, unit_cost:120, total_transaction:240,
   is_transaction_billable:true, is_excess_to_subscription:false, source_timesheet_entry_id:1,
   actual_duration_minutes:118, duration_source:'tracker actual', cost_rate_snapshot:36.50,
   cost_rate_source:'recorded', cost_snapshot_at:'2025-02-09', standard_value_snapshot:236,
   detailed_work_description:'unused narrative', note:'unused note'};
  const tracker = {timesheet_entry_id:2, billing_entity_id:2, suggested_customer_id:4,
   matched_user_id:10, employee_name:'Recorded name', date:'2025-02-05', entity:'Firm',
   category:'Research', duration:14, is_processed:false, is_deleted:false, created_at:'2025-02-05',
   cost_snapshot_at:null, standard_value_snapshot:null, ai_payload:{unused:true}};
  const tables = {
   customer_transactions:[work, {...work, transaction_id:8, customer_invoice_id:null,
    is_transaction_billable:false, is_excess_to_subscription:true, source_timesheet_entry_id:null},
    {...work, transaction_id:10, created_at:'2026-01-01'}],
   timesheet_entries:[{...tracker, timesheet_entry_id:1, is_processed:true}, tracker,
    {...tracker, timesheet_entry_id:3, standard_value_snapshot:70, cost_rate_snapshot:27,
     cost_rate_source:'recorded', cost_snapshot_at:'2025-02-05', matched_user_id:null}],
   customer_invoices:[{...base, customer_invoice_id:5, parent_invoice_id:null, invoice_number:'F-5', invoice_date:'2025-02-20',
    invoice_file_location:'issued.pdf', total_charges:240, total_write_offs:-10},
    {...base, customer_invoice_id:6, invoice_number:'F-6', invoice_date:'2025-05-02', total_charges:200}],
   invoice_issues:[{invoice_id:6, billing_entity_id:2, issued_at:'2025-05-02', payload:{legacy:false}}],
   customer_jobs:[{...base, customer_job_id:9, parent_job_id:null, job_type_id:11, agreed_job_amount:1000, is_job_complete:true}],
   customer_job_types:[{job_type_id:11, job_description:'Tax return'}],
   customer_general_work_descriptions:[{general_work_description_id:6, general_work_description:'Review'}],
   users:[{user_id:10, display_name:'Avery', is_user_active:false}],
   customers:[{customer_id:4, display_name:'Maple', is_commercial_customer:true, is_customer_active:false}],
   billing_entities:[{billing_entity_id:2, name:'Firm', active:true}],
   legacy_work_cost_estimates:[{table_name:'timesheet_entries', record_id:2, staff_id:10, source_timesheet_entry_id:null,
    cost_rate_snapshot:25, cost_rate_source:'estimated', actual_duration_minutes:14, duration_source:'tracker actual',
    billing_rate_snapshot:90, standard_value_snapshot:20, cost_snapshot_at:'2025-01-10'},
    {table_name:'timesheet_entries', record_id:4, actual_duration_minutes:20, billing_rate_snapshot:60}],
   legacy_billing_scopes:[{table_name:'customer_transactions', record_id:7, billing_entity_id:2, reporting_entity_id:2, reporting_basis:'Legacy firm'}],
   legacy_financial_entity_attributions:[{table_name:'customer_transactions', record_id:8, billing_entity_id:2}],
   recurring_charge_occurrences:[{...base, occurrence_id:1, transaction_id:7, state:'issued', period_start:'2025-02-01', period_end:'2025-02-28'}],
   customer_payments:[{...base, payment_id:15, customer_invoice_id:5, retainer_id:1, payment_amount:-50, payment_date:'2025-03-01', form_of_payment:'Retainer', note:''}],
   customer_writeoffs:[{...base, writeoff_id:16, customer_invoice_id:5, writeoff_amount:-3, writeoff_date:'2025-03-02'}],
   customer_retainers_and_prepayments:[{...base, retainer_id:1, parent_retainer_id:null, starting_amount:-100, form_of_payment:'check'}],
   retainer_events:[{...base, event_id:2, root_retainer_id:1, kind:'refund', amount:10, balance_delta:10, event_date:'2025-03-03'}],
   billing_credit_transfers:[{transfer_id:'tx', billing_entity_id:2, source_retainer_id:1, destination_retainer_id:2, amount:2}],
   ar_obligations:[{obligation_id:2, billing_entity_id:2, original_invoice_id:5}],
   ar_applications:[{...base, application_id:11, obligation_id:2, receipt_id:1, credit_id:null, direction:1,
    amount:14, reversal_of:null, source_kind:'receipt', source_key:'receipt/1', compatibility_payment_id:null, effective_date:'2025-03-01'}],
   payment_receipts:[{...base, receipt_id:1, amount:17, receipt_date:'2025-03-01', source_kind:'manual'}],
   client_credit_lots:[{...base, credit_id:1, amount:3, kind:'held_receipt', source_key:'receipt/1', effective_date:'2025-03-01'}],
   client_credit_events:[{event_id:3, billing_entity_id:2, credit_id:1, amount:1, direction:-1, effective_date:'2025-04-05'}],
   receipt_events:[{...base, event_id:5, receipt_id:1, kind:'reversed', effective_date:'2025-04-06'}],
   credit_memos:[{...base, memo_id:18, original_invoice_id:5, amount:4, effective_date:'2025-04-02'}],
   credit_memo_reversals:[{...base, reversal_id:19, memo_id:18, amount:4, effective_date:'2025-04-03'}],
   invoice_voids:[{...base, void_id:1, original_invoice_id:5, amount:230, effective_date:'2025-05-01'}],
   rebill_links:[{link_id:1, billing_entity_id:2, original_invoice_id:5, replacement_invoice_id:6, lines:[{originalTransactionId:7}]}],
   client_refunds:[{...base, refund_id:1, amount:1, effective_date:'2025-05-03'}]
  };
  let projected = false;
  setup((sql, values) => {
   const match = sql.match(tableRead);
   if (match) {
    const table = match[2];
    const columns = match[1].split(',');
    return tables[table].map(record => {
     const row = ['invoice_issues','legacy_work_cost_estimates'].includes(table) ? record : {created_at:'2025-01-01', ...record};
     if (!projected) return {row:{...row}};
     const extras = table === 'customer_transactions' ? ['detailed_work_description','note'] : ['ai_payload'];
     expect(columns, table).to.include.members(Object.keys(row).filter(key => !extras.includes(key)));
     return {row:Object.fromEntries(Object.entries(row).filter(([key]) => columns.includes(key)))};
    });
   }
   if (sql.includes('FROM public.audit_events') && values[1] === 'timesheet_entries') {
    // Recover a deleted held tracker. Its full before-image has extra fields.
    return [{entity_id:'4', before_value:{...tracker, timesheet_entry_id:4, duration:20, billing_entity_id:null, entity:'Former firm'}}];
   }
   if (sql.includes('ds2_tracker_billing_increment')) {
    expect(values).to.deep.equal([1, [2,4], [2,null], ['Firm','Former firm']]);
    return [{id:2, increment_minutes:15}, {id:4, increment_minutes:6}];
   }
   if (sql.includes('invoice_lock_policy')) return [{policy:{legacy_before:'2026-01-01'}}];
  });
  const full = await model.load(db, 1, cutoff);
  projected = true;
  const narrow = await model.load(db, 1, cutoff);
  expect(narrow.work[0]).not.to.have.property('detailed_work_description');
  expect(narrow.trackers[0]).not.to.have.property('ai_payload');
  expect(narrow.work.map(w => w.transaction_id)).to.deep.equal([7,8]);
  expect(narrow.held.map(t => t.timesheet_entry_id)).to.deep.equal([2,3,4]);
  expect(narrow.held[0].standard).to.equal(2250);
  expect(narrow.held[2].standard).to.equal(2400);
  const agreements = {where:() => agreements, then:resolve => resolve([])};
  async function outputs(data) {
   const report = model.report(data);
   const results = [report, model.summarize(data, {customerId:4}), performanceCsv(report)];
   for (const method of ['getClientRates','getTimeAllocation','getWipAging','getJobBudgets','getTaxSeasonCapacity']) {
    results.push(await service[method](() => agreements, 1, cutoff, data));
   }
   return results;
  }
  expect(await outputs(narrow)).to.deep.equal(await outputs(full));
  projected = false;
  const reportReads = { getBillingPerformance:29, getClientRates:27, getTimeAllocation:15, getWipAging:11, getJobBudgets:10, getTaxSeasonCapacity:8 };
  for (const [method, expectedReads] of Object.entries(reportReads)) {
   calls.length = 0;
   const expected = await service[method](() => agreements, 1, cutoff, full);
   const actual = await service[method](db, 1, cutoff);
   expect(calls.filter(c => tableRead.test(c.sql)), method).to.have.length(expectedReads);
   expect(JSON.stringify(actual), method).to.equal(JSON.stringify(expected));
  }
 });
});
