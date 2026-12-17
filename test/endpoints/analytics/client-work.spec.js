'use strict';

const { expect } = require('chai');
const router = require('../../../src/endpoints/analytics/analytics-router');

const start = '2023-12-31', end = '2025-01-01';
const query = { customers: '1,2,3', start, end, recordedThrough: '2025-02-01T00:00:00Z', exclude: '1' };
const client = { customer_id: 1, billing_entity_id: 4 };
const work = { ...client, transaction_id: 10, transaction_date: start, transaction_type: 'Time',
   quantity: 2, unit_cost: 50, total_transaction: 100, is_transaction_billable: true, customer_invoice_id: 7 };
const concession = { ...client, writeoff_id: 1, writeoff_date: start, writeoff_amount: -25 };
const tracker = { suggested_customer_id: 1, billing_entity_id: 4, date: end, duration: 30, category: '=Internal' };

function fixture() {
   return {
      customers: [{ customer_id: 1, display_name: 'LTDFH internal' }, { customer_id: 2, display_name: '=Other' },
         { customer_id: 3, display_name: 'Idle' }, { customer_id: 9, display_name: 'Unselected' }],
      billing_entities: [{ billing_entity_id: 4, name: 'Tax' }, { billing_entity_id: 5, name: 'Other' }],
      customer_transactions: [
         work,
         { ...work, transaction_id: 11, customer_invoice_id: null, transaction_date: end, is_transaction_billable: false,
            transaction_type: 'Charge', source_timesheet_entry_id: 8, standard_value_snapshot: 30.01 },
         { ...work, transaction_id: 12, customer_invoice_id: null, customer_id: 2, billing_entity_id: 5, standard_value_snapshot: 0.02 },
         { ...work, transaction_id: 13, transaction_date: '2023-12-30', customer_invoice_id: null },
         { ...work, transaction_id: 14, transaction_date: '2025-01-02', customer_invoice_id: null },
         { ...work, transaction_id: 15, customer_id: 9, customer_invoice_id: null }
      ],
      timesheet_entries: [{ ...tracker, timesheet_entry_id: 8, is_processed: true },
         { ...tracker, timesheet_entry_id: 9, duration: 45, standard_value_snapshot: 80 },
         { ...tracker, timesheet_entry_id: 10, suggested_customer_id: 9 }],
      customer_invoices: [{ ...client, customer_invoice_id: 7, invoice_number: 'A7', invoice_date: start, total_charges: 100 }],
      invoice_issues: [{ invoice_id: 7, issued_at: '2023-12-31T12:00:00Z',
         payload: { transactions: { allTransactionRecords: [work] }, writeOffs: { allWriteOffRecords: [concession] } } }],
      customer_writeoffs: [concession, { ...client, writeoff_id: 2, customer_invoice_id: 7, writeoff_date: end, writeoff_amount: -10.05 },
         { ...concession, writeoff_id: 3, writeoff_date: '2023-12-30' }],
      credit_memos: [{ ...client, memo_id: 1, original_invoice_id: 7, effective_date: end, amount: 5.05 }]
   };
}

// Exercise the actual router, table selection, preparation and exports without a socket.
async function read(overrides = {}, suffix = '', tables = fixture()) {
   const db = () => ({ where: () => ({ first: async () => tables.billing_entities[0] }) });
   const reads = [], transactions = [];
   db.transaction = async (fn, options) => {
      transactions.push(options);
      return fn({ raw: async (sql, bindings) => {
         expect(sql).to.match(/^SELECT /);
         if (!sql.includes('row_to_json')) return { rows: [] };
         const table = bindings[0].slice('public.'.length);
         reads.push(table);
         return { rows: (tables[table] || []).map(row => ({ row })) };
      } });
   };
   const path = '/clientWork/:accountID/:userID' + suffix;
   const get = router.stack.find(layer => layer.route?.path === path).route.stack[0].handle;
   const res = { code: 200, reads, transactions, status(n) { this.code = n; return this; },
      type(t) { this.mime = t; return this; }, setHeader(k, v) { this[k] = v; },
      set(k, v) { this[k] = v; return this; }, send(body) { this.body = body; } };
   await get({ app: { get: () => db }, params: { accountID: '6' }, query: { ...query, ...overrides } }, res);
   return res;
}

describe('Client Work Report', () => {
   it('keeps written-off and internal work, counts tracker charges once and separates suggested assignments', async () => {
      const res = await read();
      expect(res.transactions).to.deep.equal([{ isolationLevel: 'repeatable read', readOnly: true }]);
      expect(res.reads).to.include.members(['customer_jobs', 'billing_entities', 'customer_writeoffs', 'timesheet_entries']);
      const { clients, totals, detail, billing, writeoffs, unposted, period } = res.body.clientWork;
      expect(period).to.deep.equal({ start, end, asOf: end, recordedThrough: query.recordedThrough, entity: 'All businesses', entityId: null });
      expect(clients[0]).to.deep.equal({ customer_id: 1, customer: 'LTDFH internal', entries: 2, hours: 2.5,
         billable_hours: 2, nonbillable_hours: 0.5, unposted_hours: 0.75, work_value: 130.01,
         written_off: 35.05, writeoff_prebill: 25, writeoff_bad_debt: 10.05, billed: 69.95 });
      expect(detail.map(r => [r.kind, r.hours])).to.deep.equal([['Time', 2], ['Time', 2], ['Charge', 0.5]]);
      expect(unposted.map(r => r.value)).to.deep.equal([80]);
      expect(writeoffs.map(r => r.amount)).to.deep.equal([25, 10.05]);
      expect(billing.map(r => [r.invoice_number, r.amount])).to.deep.equal([['A7', 75], ['A7', -5.05]]);
      expect(clients[2].customer).to.equal('Idle');
      expect(totals.entries).to.equal(detail.length);
      for (const key of Object.keys(totals)) {
         expect(clients[2][key]).to.equal(0);
         expect(totals[key]).to.equal(clients.reduce((sum, c) => sum + Math.round(c[key] * 100), 0) / 100);
      }
   });

   it('apportions fractional posted hours across clients independently of unposted minutes', async () => {
      const tables = fixture();
      tables.customer_transactions = [1, 2].map(id => ({ ...work, transaction_id: id, customer_id: id,
         customer_invoice_id: null, actual_duration_minutes: 1 }));
      tables.timesheet_entries = [{ ...tracker, timesheet_entry_id: 8, duration: 2 }];
      const { clients, totals } = (await read({}, '', tables)).body.clientWork;
      expect(totals).to.include({ hours: 0.03, billable_hours: 0.03, unposted_hours: 0.03 });
      expect(clients.map(c => c.hours).sort()).to.deep.equal([0, 0.01, 0.02]);
      for (const row of clients) expect(row.hours).to.equal(row.billable_hours + row.nonbillable_hours);
   });

   it('clips every section at As of and includes both endpoints when As of is later', async () => {
      const early = (await read({ asOf: start })).body.clientWork;
      expect(early.totals).to.include({ entries: 2, written_off: 25, billed: 75, unposted_hours: 0 });
      const last = (await read({ start: end, asOf: '2025-01-03' })).body.clientWork;
      expect(last.totals).to.include({ entries: 1, written_off: 10.05, billed: -5.05, unposted_hours: 0.75 });
   });

   it('distinguishes worked-for and billed-by businesses', async () => {
      const tables = fixture();
      tables.legacy_billing_scopes = [{ table_name: 'customer_transactions', record_id: 10, reporting_entity_id: 5 }];
      const report = (await read({ entityId: '4' }, '', tables)).body.clientWork;
      expect(report.period.entity).to.equal('Tax');
      expect(report.totals).to.include({ entries: 1, hours: 0.5, work_value: 30.01, written_off: 35.05, billed: 69.95 });
   });

   it('rejects malformed selections, invalid ranges, unknown clients and unsupported formats', async () => {
      for (const customers of [undefined, '', '0', '-1', '1,1', '1,', '1.5', '1e2', ['1'], Array.from({ length: 201 }, (_, i) => i + 1).join(',')]) {
         expect((await read({ customers })).code).to.equal(400);
      }
      for (const invalid of [{ start: undefined }, { end: '' }, { start: '2024-02-30' }, { start: '2026-01-01' }, { entityId: '0' }]) {
         expect((await read(invalid)).code).to.equal(400);
      }
      expect((await read({ customers: '1,999' })).code).to.equal(404);
      expect((await read({ format: 'zip' }, '/export')).code).to.equal(400);
   });

   it('exports guarded CSV with signed billing, totals and all sections', async () => {
      const res = await read({}, '/export');
      expect(res['Content-Disposition']).to.equal(`attachment; filename="client_work_${start}_${end}.csv"`);
      for (const text of ['Client Work Report', 'Recorded through', 'All businesses', "'=Other", 'Totals,3,4.5',
         'Work entries', 'Write-offs', 'Billing events', 'A7,credit memo,-5.05', 'Unposted tracker work', 'Definitions']) {
         expect(res.body).to.include(text);
      }
   });

   it('produces a multipage PDF with long client names', async () => {
      const tables = fixture();
      tables.customers[0].display_name = 'Long customer name '.repeat(50);
      const res = await read({ format: 'pdf' }, '/export', tables);
      expect(res['Content-Disposition']).to.equal(`attachment; filename="client_work_${start}_${end}.pdf"`);
      expect(res.body.subarray(0, 5).toString()).to.equal('%PDF-');
      expect(res.body.toString('latin1').match(/\/Type \/Page\b/g).length).to.be.at.least(2);
   });
});
