'use strict';
const model = require('../../../src/endpoints/analytics/reporting-model');
const service = require('../../../src/endpoints/analytics/analytics-service');
const { csvBuilders } = require('../../../src/endpoints/analytics/analytics-router');
const { apportion } = require('../../../src/endpoints/analytics/time-effort');

const TABLES = ['work', 'trackers', 'invoices', 'issues', 'payments', 'writeoffs', 'retainers', 'retainerEvents', 'transfers', 'obligations', 'applications', 'receipts', 'creditLots', 'creditEvents', 'receiptEvents', 'memos', 'memoReversals', 'voids', 'rebills', 'refunds', 'occurrences', 'estimates', 'legacyScopes', 'attributions', 'customers', 'users', 'jobs', 'descriptions', 'jobTypes', 'entities'];
const TAX = 1;
const ADVISORY = 2;
const CUTOFFS = { year: 2025, asOf: '2025-12-31', recordedThrough: '2026-09-26T12:00:00Z' };

// Posted advisory time defaults to non-billable in this fixture.
const time = (transaction_id, over = {}) => {
   const minutes = over.minutes ?? 60;
   const rate = over.rate === undefined ? 30 : over.rate;
   const { minutes: _m, rate: _r, ...row } = over;
   return {
      transaction_id,
      billing_entity_id: ADVISORY,
      customer_id: 10,
      logged_for_user_id: 3,
      general_work_description_id: 1,
      transaction_type: 'Time',
      transaction_date: '2025-03-10',
      quantity: minutes / 60,
      unit_cost: 100,
      total_transaction: (minutes / 60) * 100,
      is_transaction_billable: false,
      actual_duration_minutes: minutes,
      duration_source: 'tracker actual',
      cost_rate_snapshot: rate,
      cost_rate_source: rate == null ? 'unknown' : 'recorded',
      cost_snapshot_at: '2025-03-10T00:00:00Z',
      ...row
   };
};

const tracker = (timesheet_entry_id, over = {}) => ({
   timesheet_entry_id,
   billing_entity_id: ADVISORY,
   suggested_customer_id: 10,
   matched_user_id: 3,
   employee_name: 'Avery Advisor',
   date: '2025-03-11',
   duration: 60,
   category: 'Paperwork',
   is_processed: false,
   is_deleted: false,
   cost_rate_snapshot: 30,
   cost_rate_source: 'recorded',
   cost_snapshot_at: '2025-03-11T00:00:00Z',
   standard_value_snapshot: 100,
   ...over
});

const fixture = () => ({
   entities: [
      { billing_entity_id: TAX, name: 'Tax Firm', bill_unlisted_work: true },
      { billing_entity_id: ADVISORY, name: 'Advisory Firm', bill_unlisted_work: true }
   ],
   customers: [{ customer_id: 10, display_name: 'Maple Household' }, { customer_id: 11, display_name: 'Birch Trust' }, { customer_id: 12, display_name: 'Firm Internal' }],
   users: [
      // Today's rates differ from the captured ones and must never be used.
      { user_id: 3, display_name: 'Avery Advisor', is_user_active: true, cost_rate: 999 },
      { user_id: 4, display_name: 'Blake Support', is_user_active: false, cost_rate: 999 }
   ],
   descriptions: [{ general_work_description_id: 1, general_work_description: 'Account review' }, { general_work_description_id: 2, general_work_description: 'Securities paperwork' }],
   work: [
      time(1, { minutes: 120, rate: 30 }),
      time(2, { minutes: 90, rate: 20, logged_for_user_id: 4, customer_id: 11, general_work_description_id: 2, transaction_date: '2025-04-02' }),
      time(3, { source_timesheet_entry_id: 102, minutes: 30, rate: 80, logged_for_user_id: 4, general_work_description_id: 2, transaction_date: '2025-04-20' }),
      // Tax-firm billable work, outside an advisory-only report.
      time(4, { billing_entity_id: TAX, minutes: 60, rate: 50, is_transaction_billable: true, customer_id: 11 }),
      // A flat charge has no hours and no labor.
      { transaction_id: 5, billing_entity_id: ADVISORY, customer_id: 10, general_work_description_id: 1, transaction_type: 'Charge', transaction_date: '2025-03-12', quantity: 1, unit_cost: 40, total_transaction: 40, is_transaction_billable: false },
      // Outside the selected year.
      time(6, { transaction_date: '2024-12-31' })
   ],
   trackers: [
      tracker(100, { duration: 45, matched_user_id: 4, employee_name: ' blake support ', cost_rate_snapshot: 20, suggested_customer_id: 11 }),
      tracker(101, { duration: 15, suggested_customer_id: null, category: '', date: '2025-05-01' }),
      // Already posted or deleted rows never count again.
      tracker(102, { is_processed: true, duration: 30, cost_rate_snapshot: 80 }),
      tracker(103, { is_deleted: true })
   ]
});

const prepare = (data, options) => {
   const d = { options: model.options(options), policy: {}, accountId: 1 };
   for (const name of TABLES) d[name] = data[name] || [];
   return model.prepare(d);
};

const run = async ({ data = fixture(), ...input } = {}) => {
   const options = { ...CUTOFFS, entityId: ADVISORY, ...input };
   return service.getTimeAllocation(null, 1, options, prepare(data, options));
};

// A flat Charge posted from a tracker row, as moveToTransactions stores it.
const flatCharge = (transaction_id, source_timesheet_entry_id, over = {}) => ({
   transaction_id,
   source_timesheet_entry_id,
   billing_entity_id: ADVISORY,
   customer_id: 10,
   logged_for_user_id: 3,
   general_work_description_id: 1,
   transaction_type: 'Charge',
   transaction_date: '2025-03-11',
   quantity: 1,
   unit_cost: 40,
   total_transaction: 40,
   is_transaction_billable: false,
   actual_duration_minutes: 60,
   duration_source: 'tracker actual',
   cost_rate_snapshot: 30,
   cost_rate_source: 'recorded',
   cost_snapshot_at: '2025-03-11T00:00:00Z',
   ...over
});

const TABLE_NAMES = {
   work: 'customer_transactions', trackers: 'timesheet_entries', estimates: 'legacy_work_cost_estimates', invoices: 'customer_invoices',
   issues: 'invoice_issues', customers: 'customers', users: 'users', descriptions: 'customer_general_work_descriptions', entities: 'billing_entities'
};
const checkedType = (billing_entity_id, subject_id) => ({ billing_entity_id, subject_kind: 'work_description', subject_id, is_billable: true });

// The report through its real loader, with the business's work-type rules stored
// beside the rows. Classification must not depend on those editable rules.
const runLoaded = async (data, entityId, rules = []) => {
   const tables = Object.fromEntries(Object.entries(TABLE_NAMES).map(([name, table]) => [table, data[name] || []]));
   tables.billability_rules = rules;
   const db = () => {
      let wanted;
      const query = {
         where: filter => ((wanted = filter.billing_entity_id), query),
         first: async () => data.entities.find(e => e.billing_entity_id === wanted)
      };
      return query;
   };
   db.isTransaction = true;
   db.raw = async (sql, bindings) => {
      if (sql.includes('billability_rules')) return { rows: tables.billability_rules };
      if (!sql.startsWith('SELECT row_to_json')) return { rows: [] };
      const rows = tables[bindings[0].replace('public.', '')] || [];
      // Return only the projected columns, as PostgreSQL would.
      if (bindings[0] === 'public.invoice_issues') return { rows: rows.map(row => ({ row })) };
      const columns = /FROM \(SELECT (.+?) FROM/.exec(sql)[1];
      const project = row => (columns === '*' ? row : Object.fromEntries(columns.split(',').map(c => [c, row[c]])));
      return { rows: rows.map(row => ({ row: project(row) })) };
   };
   return service.getTimeAllocation(db, 1, { ...CUTOFFS, entityId });
};

const BREAKDOWNS = ['byWorkType', 'byStaff', 'byClient', 'byMonth'];
const ADDITIVE = ['hours', 'billable_hours', 'nonbillable_hours', 'unposted_hours', 'known_labor_cost', 'estimated_labor_cost', 'standard_work_value', 'unknown_cost_standard_value'];
const COUNTS = ['entries', 'estimated_cost_count', 'unknown_cost_count'];
const hundredths = n => Math.round(n * 100);
const expectReconciled = effort => {
   for (const name of BREAKDOWNS) {
      for (const field of ADDITIVE) expect(effort[name].reduce((n, r) => n + hundredths(r[field]), 0), `${name}.${field}`).to.equal(hundredths(effort.summary[field]));
      const laborCost = effort[name].some(row => row.labor_cost == null)
         ? null
         : effort[name].reduce((total, row) => total + hundredths(row.labor_cost), 0) / 100;
      expect(laborCost, name + '.labor_cost').to.equal(effort.summary.labor_cost);
      for (const field of COUNTS) expect(effort[name].reduce((n, r) => n + r[field], 0), `${name}.${field}`).to.equal(effort.summary[field]);
      for (const row of effort[name]) expect(hundredths(row.billable_hours) + hundredths(row.nonbillable_hours) + hundredths(row.unposted_hours), `${name} row hours`).to.equal(hundredths(row.hours));
   }
};
const pick = (row, ...keys) => Object.fromEntries(keys.map(k => [k, row[k]]));

describe('Time Allocation effort for a non-billable business', () => {
   it('shows hours and captured labor cost although nothing is billed', async () => {
      const result = await run();
      // The older summary classifies posted hours the same way; held stays apart.
      expect(result.summary).to.include({ total_hours: 4, billable_hours: 0, nonbillable_hours: 4, billable_pct: 0, held_hours: 1, billed_amount: 0 });
      // Posted 60 + 30 + 40; unposted 15 (45 min at 20) + 7.50 (15 min at 30).
      expect(result.effort.summary).to.include({
         hours: 5, billable_hours: 0, nonbillable_hours: 4, unposted_hours: 1, share_of_hours_pct: 100,
         labor_cost: 152.5, known_labor_cost: 152.5, cost_status: 'recorded', unknown_cost_count: 0, estimated_cost_count: 0, entries: 5
      });
      expectReconciled(result.effort);
   });

   it('breaks the same totals down by work type, staff, client and month', async () => {
      const { effort } = await run();
      const rows = (name, key) => effort[name].map(r => pick(r, key, 'hours', 'nonbillable_hours', 'unposted_hours', 'labor_cost', 'share_of_hours_pct'));
      const row = (key, label, hours, nonbillable_hours, unposted_hours, labor_cost, share_of_hours_pct) => ({ [key]: label, hours, nonbillable_hours, unposted_hours, labor_cost, share_of_hours_pct });
      expect(rows('byWorkType', 'work_type')).to.deep.equal([
         row('work_type', 'Account review', 2, 2, 0, 60, 40),
         row('work_type', 'Securities paperwork', 2, 2, 0, 70, 40),
         row('work_type', 'Unposted tracker work: Paperwork', 0.75, 0, 0.75, 15, 15),
         row('work_type', 'Unposted tracker work: (uncategorized)', 0.25, 0, 0.25, 7.5, 5)
      ]);
      expect(rows('byStaff', 'staff')).to.deep.equal([
         row('staff', 'Blake Support', 2.75, 2, 0.75, 85, 55),
         row('staff', 'Avery Advisor', 2.25, 2, 0.25, 67.5, 45)
      ]);
      expect(effort.byStaff.map(r => [r.user_id, r.is_active])).to.deep.equal([[4, false], [3, true]]);
      expect(rows('byClient', 'customer')).to.deep.equal([
         row('customer', 'Maple Household', 2.5, 2.5, 0, 100, 50),
         row('customer', 'Birch Trust', 2.25, 1.5, 0.75, 45, 45),
         row('customer', 'Unassigned tracker work', 0.25, 0, 0.25, 7.5, 5)
      ]);
      expect(effort.byMonth.map(r => [r.year, r.month, r.hours, r.labor_cost])).to.deep.equal([[2025, 3, 2.75, 75], [2025, 4, 2, 70], [2025, 5, 0.25, 7.5]]);
   });

   it('ranks top clients by hours (assigned only) and top work types by cost', async () => {
      const { effort } = await run();
      expect(effort.topClientsByHours.map(r => r.customer_id)).to.deep.equal([10, 11]);
      expect(effort.topWorkTypesByCost.map(r => [r.work_type, r.known_labor_cost])).to.deep.equal([
         ['Securities paperwork', 70], ['Account review', 60], ['Unposted tracker work: Paperwork', 15], ['Unposted tracker work: (uncategorized)', 7.5]
      ]);
   });

   it('limits the top lists to ten while the full breakdown keeps every row', async () => {
      const data = fixture();
      data.trackers = [];
      data.work = Array.from({ length: 12 }, (_, i) => time(i + 1, { customer_id: 100 + i, general_work_description_id: 100 + i, minutes: 6 * (i + 1) }));
      data.descriptions = data.work.map(w => ({ general_work_description_id: w.general_work_description_id, general_work_description: `Type ${w.transaction_id}` }));
      const { effort } = await run({ data });
      expect(effort.byClient).to.have.length(12);
      expect(effort.byWorkType).to.have.length(12);
      expect(effort.topClientsByHours.map(r => r.customer_id)).to.deep.equal([111, 110, 109, 108, 107, 106, 105, 104, 103, 102]);
      expect(effort.topWorkTypesByCost).to.have.length(10);
      expect(effort.topWorkTypesByCost[0].work_type).to.equal('Type 12');
      expectReconciled(effort);
   });

   it('keeps billable and non-billable hours apart across all businesses', async () => {
      const { effort } = await run({ entityId: 'all' });
      expect(effort.summary).to.include({ hours: 6, billable_hours: 1, nonbillable_hours: 4, unposted_hours: 1, labor_cost: 202.5 });
      expect(effort.byClient.find(r => r.customer_id === 11)).to.include({ hours: 3.25, billable_hours: 1, nonbillable_hours: 1.5, unposted_hours: 0.75, labor_cost: 95 });
      expectReconciled(effort);
   });

   it('keeps an approved billing-business line billable before and after a work-type rule change', async () => {
      const data = fixture();
      data.work = [time(1, { billing_entity_id: TAX, is_transaction_billable: true })];
      data.trackers = [tracker(100, { billing_entity_id: TAX })];
      const before = await runLoaded(data, TAX, []);
      expect(before.summary).to.include({ billable_hours: 1, nonbillable_hours: 0, held_hours: 1 });
      expect(before.effort.summary).to.include({ billable_hours: 1, nonbillable_hours: 0, unposted_hours: 1 });
      // The business now bills only another work type and unchecks this one; the
      // line stays as approved at the same Recorded through.
      data.entities[0].bill_unlisted_work = false;
      const after = await runLoaded(data, TAX, [checkedType(TAX, 2), { ...checkedType(TAX, 1), is_billable: false }]);
      expect(after).to.deep.equal(before);
   });

   describe('tracker time posted as a flat Charge', () => {
      const pending = () => {
         const data = fixture();
         data.work = [];
         data.trackers = [tracker(100)];
         return data;
      };
      const posted = (over = {}) => {
         const data = pending();
         data.trackers[0].is_processed = true;
         data.work = [flatCharge(20, 100, over)];
         return data;
      };

      it('keeps the hour and the captured cost after posting', async () => {
         const before = await run({ data: pending() });
         expect(before.effort.summary).to.include({ hours: 1, unposted_hours: 1, labor_cost: 30, entries: 1 });
         const after = await run({ data: posted() });
         expect(after.effort.summary).to.include({ hours: 1, billable_hours: 0, nonbillable_hours: 1, unposted_hours: 0, labor_cost: 30, cost_status: 'recorded', entries: 1 });
         expect(after.effort.byStaff[0]).to.include({ user_id: 3, hours: 1, labor_cost: 30 });
         expect(after.effort.byWorkType[0]).to.include({ work_type: 'Account review', hours: 1 });
         // The older measures still give a charge no hours.
         expect(after.summary).to.include({ total_hours: 0, held_hours: 0 });
         expectReconciled(after.effort);
      });

      it('uses the posted Charge billable flag', async () => {
         const data = posted({ is_transaction_billable: true });
         data.entities[1].bill_unlisted_work = false;
         expect((await run({ data })).effort.summary).to.include({ billable_hours: 1, nonbillable_hours: 0 });
      });

      it('reads duration and cost from a source linked only by the legacy estimate', async () => {
         const legacy = { cost_snapshot_at: null, cost_rate_snapshot: null, cost_rate_source: null };
         const data = posted({ ...legacy, source_timesheet_entry_id: null, actual_duration_minutes: null, duration_source: null });
         Object.assign(data.trackers[0], legacy);
         data.estimates = [
            { table_name: 'customer_transactions', record_id: 20, source_timesheet_entry_id: 100, cost_rate_snapshot: 99, cost_rate_source: 'estimated' },
            { table_name: 'timesheet_entries', record_id: 100, staff_id: 3, cost_rate_snapshot: 30, cost_rate_source: 'estimated', actual_duration_minutes: 60 }
         ];
         const { effort } = await run({ data });
         expect(effort.summary).to.include({ hours: 1, labor_cost: 30, cost_status: 'estimated', entries: 1 });
      });

      it('counts a source once and gives a standalone charge no hours', async () => {
         const twice = posted();
         twice.work.push(flatCharge(21, 100), flatCharge(22, null, { actual_duration_minutes: null }));
         expect((await run({ data: twice })).effort.summary).to.include({ hours: 1, labor_cost: 30, entries: 1 });
         // A Time entry already carries the source's hours.
         const timed = posted();
         timed.work.push(time(23, { source_timesheet_entry_id: 100, transaction_date: '2025-03-11' }));
         expect((await run({ data: timed })).effort.summary).to.include({ hours: 1, labor_cost: 30, entries: 1 });
      });

      it('applies business, period and customer filters and offers the year', async () => {
         for (const input of [{ entityId: TAX }, { asOf: '2025-03-10' }, { excludeIds: [10] }]) {
            expect((await run({ data: posted(), ...input })).effort.summary, JSON.stringify(input)).to.include({ hours: 0, entries: 0 });
         }
         expect((await run({ data: posted() })).effort.availableYears).to.deep.equal([2025]);
      });
   });

   it('keeps legacy held cost with the captured employee after a rename and a reused name', async () => {
      const data = fixture();
      data.users = [
         { user_id: 3, display_name: 'Avery Renamed', is_user_active: true },
         { user_id: 5, display_name: 'Avery Advisor', is_user_active: true }
      ];
      data.work = [];
      const legacy = { matched_user_id: null, cost_snapshot_at: null, cost_rate_snapshot: null, cost_rate_source: null };
      data.trackers = [tracker(100, legacy)];
      data.estimates = [{ table_name: 'timesheet_entries', record_id: 100, staff_id: 3, cost_rate_snapshot: 25, cost_rate_source: 'estimated', actual_duration_minutes: 60 }];
      const { effort } = await run({ data });
      expect(effort.byStaff).to.have.length(1);
      expect(effort.byStaff[0]).to.include({ user_id: 3, staff: 'Avery Renamed', known_labor_cost: 25 });
      // A cost captured again on the row replaces the estimate's identity.
      data.trackers = [tracker(100, { matched_user_id: null })];
      expect((await run({ data })).effort.byStaff[0]).to.include({ user_id: null, staff: 'Avery Advisor', is_active: null, known_labor_cost: 30 });
   });

   it('does not give a captured tracker cost to whoever has the employee name today', async () => {
      const data = fixture();
      // The employee captured as "Avery Advisor" was renamed; another took the name.
      data.users = [
         { user_id: 3, display_name: 'Avery Renamed', is_user_active: true },
         { user_id: 5, display_name: 'Avery Advisor', is_user_active: true }
      ];
      data.work = [time(1, { logged_for_user_id: 5, minutes: 30, rate: 80 })];
      // The row carries its own cost snapshot and no stored staff ID.
      data.trackers = [tracker(100, { matched_user_id: null })];
      const staff = async () => (await run({ data })).effort.byStaff.map(r => [r.user_id, r.staff, r.is_active, r.hours, r.labor_cost]);
      expect(await staff()).to.deep.equal([[null, 'Avery Advisor', null, 1, 30], [5, 'Avery Advisor', true, 0.5, 40]]);
      // A stored staff ID identifies the same person under today's name.
      data.trackers = [tracker(100)];
      expect(await staff()).to.deep.equal([[3, 'Avery Renamed', true, 1, 30], [5, 'Avery Advisor', true, 0.5, 40]]);
   });

   it('loads the captured estimate identity and the posted billable flag', async () => {
      const data = fixture();
      data.users.push({ user_id: 5, display_name: 'Former Name', is_user_active: true });
      data.work = [time(1, { is_transaction_billable: true })];
      data.trackers = [tracker(100, { matched_user_id: null, employee_name: 'Former Name', cost_snapshot_at: null, cost_rate_snapshot: null, cost_rate_source: null })];
      data.estimates = [{ table_name: 'timesheet_entries', record_id: 100, staff_id: 3, cost_rate_snapshot: 25, cost_rate_source: 'estimated' }];
      const result = await runLoaded(data, 'all');
      expect(result.effort.byStaff.map(r => r.user_id)).to.deep.equal([3]);
      expect(result.effort.summary).to.include({ billable_hours: 1, nonbillable_hours: 0, unposted_hours: 1 });
      expect(result.summary).to.include({ billable_hours: 1, nonbillable_hours: 0, held_hours: 1 });
   });

   it('takes shares and ranking from unrounded durations, breaking ties by name', async () => {
      const data = fixture();
      data.trackers = [];
      // Input order is the reverse of the name order.
      data.work = [time(1, { customer_id: 10, minutes: 1 }), time(2, { customer_id: 11, minutes: 1 })];
      const { effort } = await run({ data });
      expect(effort.byClient.map(r => [r.customer, r.hours, r.share_of_hours_pct])).to.deep.equal([['Birch Trust', 0.02, 50], ['Maple Household', 0.01, 50]]);
      expect(effort.topClientsByHours.map(r => r.customer_id)).to.deep.equal([11, 10]);
      expectReconciled(effort);
      // A longer duration outranks an earlier name even when both display alike.
      data.work = [time(1, { customer_id: 11, minutes: 1 }), time(2, { customer_id: 10, minutes: 1.1 }), time(3, { customer_id: 12, minutes: 1 })];
      expect((await run({ data })).effort.topClientsByHours.map(r => r.customer_id)).to.deep.equal([10, 11, 12]);
   });

   it('keeps the existing half-cent labor figure in Billing Performance and Client Rates', async () => {
      const data = fixture();
      data.trackers = [];
      data.work = [time(1, { minutes: 1, rate: 11.7, is_transaction_billable: true, customer_invoice_id: 1 })];
      data.invoices = [{ customer_invoice_id: 1, customer_id: 10, billing_entity_id: ADVISORY, invoice_date: '2025-04-30', created_at: '2025-04-30', total_charges: 1.67, total_write_offs: 0 }];
      data.issues = [{ invoice_id: 1, issued_at: '2025-04-30T00:00:00Z', payload: {} }];
      const options = { ...CUTOFFS, entityId: ADVISORY };
      const prepared = prepare(data, options);

      const { effort } = await service.getTimeAllocation(null, 1, options, prepared);
      expect(effort.summary).to.include({ labor_cost: 0.2, known_labor_cost: 0.2 });

      const performance = await service.getBillingPerformance(null, 1, options, prepared);
      expect(performance.totals).to.include({ labor_cost: 0.19, known_labor_cost: 0.19, margin: 1.48 });
      expect(performance.work[0].labor_cost).to.equal(0.19);
      expect(performance.cohorts[0].labor_cost).to.equal(0.19);

      const noAgreements = { where: () => noAgreements, then: resolve => resolve([]) };
      const rates = await service.getClientRates(() => noAgreements, 1, { ...options, yearsBack: 1 }, prepared);
      expect(rates.clients[0].years[2025]).to.include({ labor_cost: 0.19, margin: 1.48 });
   });

   it('rounds half-cent effort labor the same way for posted and unposted work', async () => {
      // One minute at 11.70 an hour is exactly 19.5 cents.
      expect(model.laborCents(1, 11.7)).to.equal(20);
      expect(model.laborCents(1, '11.7000')).to.equal(20);
      expect(model.laborCents(-1, 11.7)).to.equal(-20);
      expect(model.laborCents(60, null)).to.equal(0);
      const data = fixture();
      data.work = [time(1, { minutes: 1, rate: 11.7 })];
      data.trackers = [];
      expect((await run({ data })).effort.summary).to.include({ labor_cost: 0.2 });
      data.work = [];
      data.trackers = [tracker(100, { duration: 1, cost_rate_snapshot: 11.7 })];
      expect((await run({ data })).effort.summary).to.include({ labor_cost: 0.2 });
   });

   it('applies the customer exclusion list to posted and unposted work', async () => {
      const { effort } = await run({ excludeIds: [11] });
      expect(effort.byClient.map(r => r.customer_id)).to.deep.equal([10, null]);
      expect(effort.summary).to.include({ hours: 2.75, nonbillable_hours: 2.5, unposted_hours: 0.25, labor_cost: 107.5 });
      expectReconciled(effort);
   });

   it('obeys As of for posted and unposted work', async () => {
      const { effort } = await run({ asOf: '2025-03-31' });
      expect(effort.summary).to.include({ hours: 2.75, nonbillable_hours: 2, unposted_hours: 0.75, labor_cost: 75 });
   });

   it('labels recorded, estimated and unknown cost the way Client Rates does', async () => {
      const data = fixture();
      data.work = [
         time(1, { minutes: 60, rate: 30 }),
         // Historical row: the rate comes from the estimate sidecar.
         time(2, { customer_id: 11, minutes: 60, cost_snapshot_at: null, cost_rate_snapshot: null, cost_rate_source: null }),
         time(3, { general_work_description_id: 2, logged_for_user_id: 4, minutes: 30, rate: null }),
         // A captured rate on quantity-only hours is still an estimate.
         time(4, { customer_id: 11, minutes: 60, rate: 10, duration_source: 'estimated from quantity' })
      ];
      data.estimates = [
         { table_name: 'customer_transactions', record_id: 2, cost_rate_snapshot: 25, cost_rate_source: 'estimated', actual_duration_minutes: 60, duration_source: 'tracker actual' },
         { table_name: 'timesheet_entries', record_id: 100, cost_rate_snapshot: 12, cost_rate_source: 'estimated', actual_duration_minutes: 60, duration_source: 'tracker actual' }
      ];
      const legacyHeld = { cost_snapshot_at: null, cost_rate_snapshot: null, cost_rate_source: null };
      data.trackers = [
         tracker(100, { ...legacyHeld, suggested_customer_id: 11 }),
         // No matching employee: the name is kept and the cost stays unknown.
         tracker(101, { matched_user_id: null, user_id: 3, employee_name: 'Casey Temp', cost_rate_snapshot: null, cost_rate_source: 'unknown' })
      ];
      const { effort } = await run({ data });
      expect(effort.summary).to.include({
         labor_cost: null, known_labor_cost: 77, cost_status: 'unknown',
         estimated_cost_count: 3, estimated_labor_cost: 47, unknown_cost_count: 2, unknown_cost_standard_value: 150
      });
      expect(effort.byClient.find(r => r.customer_id === 11)).to.include({ labor_cost: 47, known_labor_cost: 47, cost_status: 'estimated', estimated_cost_count: 3 });
      expect(effort.byClient.find(r => r.customer_id === 10)).to.include({ labor_cost: null, known_labor_cost: 30, cost_status: 'unknown', unknown_cost_count: 2 });
      expect(effort.byStaff.find(r => r.staff === 'Casey Temp')).to.include({ user_id: null, is_active: null, labor_cost: null, hours: 1 });
      expectReconciled(effort);
   });

   it('apportions fractional hours so every breakdown still adds to the summary', async () => {
      const data = fixture();
      data.trackers = [tracker(100, { duration: 10, suggested_customer_id: 12 })];
      data.work = [10, 11, 12, 10, 11, 12, 10].map((customer_id, i) =>
         time(i + 1, { customer_id, minutes: 10, rate: 31, logged_for_user_id: i % 2 ? 3 : 4, general_work_description_id: 1 + (i % 2), transaction_date: `2025-0${1 + (i % 3)}-10` })
      );
      const result = await run({ data });
      // Eighty minutes are 1.33 hours. Rounding the posted 70 and held 10 minutes
      // separately would report 1.34.
      expect(result.effort.summary).to.include({ hours: 1.33, billable_hours: 0, nonbillable_hours: 1.17, unposted_hours: 0.16 });
      // The earlier summary keeps its own rounding of each separate measure.
      expect(result.summary).to.include({ nonbillable_hours: 1.17, held_hours: 0.17 });
      expectReconciled(result.effort);
      expect(apportion([100 / 6, 100 / 6, 100 / 6], 50)).to.deep.equal([17, 17, 16]);
      expect(apportion([700000, 100000], 133, 6000)).to.deep.equal([117, 16]);
   });

   it('counts a posted entry and its tracker source once', async () => {
      const data = fixture();
      data.work = [time(1, { source_timesheet_entry_id: 100 })];
      data.trackers = [tracker(100)];
      const { effort } = await run({ data });
      expect(effort.summary).to.include({ hours: 1, unposted_hours: 0, labor_cost: 30, entries: 1 });
   });

   it('counts two legacy Time copies of a tracker once, before filtering the canonical row', async () => {
      const data = fixture();
      const legacy = { actual_duration_minutes: null, duration_source: null, cost_snapshot_at: null, cost_rate_snapshot: null, cost_rate_source: null };
      data.trackers = [tracker(100, { is_processed: true })];
      data.work = [time(12, { ...legacy, billing_entity_id: TAX, customer_id: 11, transaction_date: '2024-12-31' }), time(7, legacy)];
      data.estimates = data.work.map(w => ({
         table_name: 'customer_transactions', record_id: w.transaction_id, source_timesheet_entry_id: 100,
         actual_duration_minutes: 60, duration_source: 'tracker actual', cost_rate_snapshot: 30, cost_rate_source: 'estimated'
      }));
      const { effort } = await run({ data, entityId: 'all', start: '2024-01-01' });
      expect(effort.summary).to.include({ hours: 1, labor_cost: 30, cost_status: 'estimated', entries: 1 });
      expect(effort.byClient.map(r => r.customer_id)).to.deep.equal([10]);
      expect(effort.availableYears).to.deep.equal([2025]);
      expectReconciled(effort);
      for (const options of [{ entityId: TAX }, { entityId: 'all', excludeIds: [10] }, { entityId: 'all', year: 2024 }]) {
         expect((await run({ data, start: '2024-01-01', ...options })).effort.summary.entries).to.equal(0);
      }
      data.work.push(time(21), time(22));
      const withManual = (await run({ data })).effort;
      expect(withManual.summary).to.include({ hours: 3, labor_cost: 90, entries: 3 });
      expectReconciled(withManual);
   });

   it('counts a processed orphan as unposted effort and its posted copy as posted effort', async () => {
      const data = fixture();
      data.work = [];
      data.trackers = [tracker(100, { is_processed: true })];
      const orphan = await run({ data });
      expect(orphan.effort.summary).to.include({ hours: 1, unposted_hours: 1, labor_cost: 30, cost_status: 'recorded', entries: 1 });
      expect(orphan.effort.availableYears).to.deep.equal([2025]);
      expect(orphan.summary.held_hours).to.equal(0);
      expectReconciled(orphan.effort);

      data.work.push(time(1, { source_timesheet_entry_id: 100, customer_id: 11 }));
      const { effort } = await run({ data });
      expect(effort.summary).to.include({ hours: 1, nonbillable_hours: 1, unposted_hours: 0, labor_cost: 30, entries: 1 });
      expect(effort.byClient.map(r => r.customer_id)).to.deep.equal([11]);
      expectReconciled(effort);
   });

   it('returns a zero report with no share for a business without work', async () => {
      const { effort } = await run({ data: { entities: fixture().entities } });
      expect(effort.summary).to.include({ hours: 0, labor_cost: 0, cost_status: 'recorded', share_of_hours_pct: null, entries: 0 });
      for (const name of [...BREAKDOWNS, 'topClientsByHours', 'topWorkTypesByCost']) expect(effort[name]).to.deep.equal([]);
      expect(effort.availableYears).to.deep.equal([]);
   });

   it('offers years that contain only unposted tracker work', async () => {
      const data = fixture();
      data.work = [];
      const result = await run({ data });
      expect(result.availableYears).to.deep.equal([]);
      expect(result.effort.availableYears).to.deep.equal([2025]);
   });

   it('exports every effort section with the hour, cost and basis columns', async () => {
      const data = fixture();
      data.customers[0].display_name = '=Maple';
      data.work.push(time(7, { customer_id: 11, rate: null }));
      const lines = csvBuilders.buildTimeAllocationCsvLines(await run({ data }));
      const header = 'Hours,Billable Hours,Non-Billable Hours,Unposted Hours,Share of Total Hours %,Labor Cost,Known Labor Cost,Cost Basis,Estimated Cost Rows,Estimated Labor Amount,Unknown Cost Rows,Standard Value With Unknown Cost,Standard Work Value,Entries';
      const after = title => lines.slice(lines.indexOf(title) + 1);
      for (const [title, identity] of [
         ['Effort by Work Type', 'Work Type'], ['Effort by Staff', 'Staff ID,Staff,Active Staff'], ['Effort by Client', 'Customer ID,Customer'],
         ['Effort by Month', 'Year,Month'], ['Top Clients by Hours', 'Customer ID,Customer'], ['Top Work Types by Cost', 'Work Type']
      ]) expect(after(title)[0], title).to.equal(`${identity},${header}`);
      expect(after('Effort Summary (all tracked time)').slice(0, 2)).to.deep.equal([header, '6,0,5,1,100,,152.5,unknown,0,0,1,100,700,6']);
      expect(after('Effort by Client')).to.include("10,'=Maple,2.5,0,2.5,0,41.67,100,100,recorded,0,0,0,0,250,2");
      // Blake is inactive.
      expect(after('Effort by Staff')).to.include('4,Blake Support,false,2.75,0,2,0.75,45.83,85,85,recorded,0,0,0,0,300,3');
   });
});
