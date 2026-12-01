'use strict';
// Create invoices pre-bill checks: the current code must return exactly what the code before the set-based grid load and
// the codes-only logic pass returned. No database: the frozen reference (_prebillReference.js, verbatim old code) and
// the current explain-logic run on the same synthetic lines (dummy ids and text only).
//
//  - The pre-bill LOAD now sends only the columns the four line tests read (plus `notes` only for lines whose job label
//    starts with four digits) and in no order. This spec feeds the current logic exactly such rows, and the reference
//    the full rows in SQL order, and requires the same Map: same keys, same order, same { count, codes }.
//  - The same equivalence against Postgres (the actual SQL, several businesses, the route response):
//    test/integration/scenario-prebill-checks-equivalence.integration.spec.js.
const logic = require('../../../src/endpoints/accountAudit/explain/explain-logic');
const queries = require('../../../src/endpoints/accountAudit/explain/explain-queries');
const { preBillChecksBefore, SLIM_COLUMNS, slim } = require('./_prebillReference');

// ── synthetic data ───────────────────────────────────────────────────────────────────────────────
const mulberry32 = seed => () => {
   seed |= 0; seed = (seed + 0x6D2B79F5) | 0;
   let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
   t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
   return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
};
const pick = (r, values) => values[Math.floor(r() * values.length)];
const shuffled = (r, values) => {
   const out = [...values];
   for (let i = out.length - 1; i > 0; i--) { const j = Math.floor(r() * (i + 1)); [out[i], out[j]] = [out[j], out[i]]; }
   return out;
};

const ENTITIES = [1, 2, 3, null];
// Labels: a year, another year, no year, no label (no job), a year that is not a whole word ('20256'), a year followed by a letter.
const LABELS = ['2025 Tax Return', '2024 Audit', 'Payroll', null, '20256 odd', '2025é x', '2025'];
const NOTES = ['', null, 'work for 2025', 'work for 2024 and 2025', 'prepared 2024 return', 'FY2025', 'nothing', '2025 2025'];
const DATES = ['2026-09-30', '2026-10-15', '2026-10-31', '2026-11-10', '2026-11-28'];
const CLIENTS = 12;      // clients 1..12 are listed on the grid
const UNLISTED = [13, 14]; // clients with lines that are not listed (inactive, or internal): they must change nothing

const makeLine = (r, id) => ({
   transaction_id: id, customer_id: 1 + Math.floor(r() * (CLIENTS + UNLISTED.length)), entity_id: pick(r, ENTITIES),
   // Locked: already on an issued statement. Held back: not billable. The grid load never returns either, the logic must still ignore them.
   customer_invoice_id: r() < 0.2 ? 1000 + id : null, is_transaction_billable: pick(r, [true, true, true, true, false, 't', 'true']),
   total_transaction: (r() * 500).toFixed(2), quantity: '1.00', transaction_type: pick(r, ['Time', 'Charge']),
   transaction_date: pick(r, DATES), notes: pick(r, NOTES),
   customer_job_id: r() < 0.15 ? null : 50 + Math.floor(r() * 5), // no job
   job_entity_id: pick(r, [null, null, 1, 2, 3]), category_entity_id: pick(r, [null, null, null, 1, 2]), job_label: pick(r, LABELS),
   rule_reasons: pick(r, [[], [], [], [], ['Unlisted work'], ['Job type: Payroll']]),
   tracker_reasons: pick(r, [[], [], [], [], null, ['Tracker business Dummy: not billable there']]),
   source_timesheet_entry_id: null, tracker_link_entry_ids: null, after_branch: false
});
const makeRows = r => {
   const rows = [];
   for (let customer = 1; customer <= CLIENTS; customer++) {
      for (const entity of ENTITIES) {
         if (r() < 0.25) continue; // not every client is listed under every business
         rows.push({ customer_id: customer, billing_entity_id: entity, lastWorkThrough: pick(r, ['2026-10-31', '2026-09-30', null, '2026-11-28']),
            openDraftId: pick(r, [null, null, null, 5]) });
      }
   }
   return shuffled(r, rows);
};
const dataset = seed => {
   const r = mulberry32(seed);
   const lines = Array.from({ length: Math.floor(r() * 120) }, (_, i) => makeLine(r, i + 1));
   return { r, rows: makeRows(r), lines };
};

// A pending bill-day write-off on client 3's newest statement, which only counts under the legacy gate.
const billday = {
   statements: [{ customer_invoice_id: 1, parent_invoice_id: null, customer_id: 3, entity_id: 1, invoice_number: 'INV-1', invoice_date: '2026-09-30',
      end_date: '2026-09-30', created_at_exact: '2026-09-30 10:00:00.000000', beginning_balance: 0, total_charges: 0, total_write_offs: 50, total_amount_due: 0,
      notes: '', has_issue: false }],
   writeoffs: [{ writeoff_id: 9, customer_id: 3, entity_id: 1, writeoff_date: '2026-09-30', writeoff_amount: -50, created_at_exact: '2026-09-30 09:00:00.000000' }]
};

const entries = map => [...map.entries()];

describe('pre-bill checks: current code against the frozen reference', () => {
   it('returns the same Map (keys, order, counts, codes) for 300 synthetic accounts, with and without the legacy gate', () => {
      const seen = new Set();
      let scopes = 0, withCodes = 0, clean = 0;
      for (let seed = 1; seed <= 300; seed++) {
         const { rows, lines } = dataset(seed);
         for (const legacyGate of [false, true]) {
            const before = preBillChecksBefore({ rows, lines, ...billday, legacyGate });
            const after = logic.preBillChecks({ rows, lines: lines.map(slim), ...billday, legacyGate });
            expect(entries(after), `seed ${seed} legacyGate ${legacyGate}`).to.deep.equal(entries(before));
            if (legacyGate) continue;
            for (const v of after.values()) { scopes++; v.count ? withCodes++ : clean++; v.codes.forEach(c => seen.add(c)); }
         }
      }
      // The comparison is not vacuous: every code the grid shows occurred somewhere, and so did clean scopes.
      expect([...seen].sort()).to.deep.equal(['late_work', 'open_draft', 'unbilled_not_billable_type', 'wrong_business_job', 'wrong_year_job']);
      expect(withCodes).to.be.greaterThan(100);
      expect(clean).to.be.greaterThan(100);
      expect(scopes).to.equal(withCodes + clean);
      const gated = logic.preBillChecks({ rows: [{ customer_id: 3, billing_entity_id: 1, lastWorkThrough: null, openDraftId: null }], lines: [], ...billday, legacyGate: true });
      expect(gated.get('3:1').codes).to.deep.equal(['billday_writeoff_double_credit']);
   });

   it('does not depend on the order of the lines (the load no longer sorts them)', () => {
      for (let seed = 1; seed <= 100; seed++) {
         const { r, rows, lines } = dataset(seed);
         const sorted = lines.map(slim);
         const expected = entries(logic.preBillChecks({ rows, lines: sorted, ...billday }));
         for (let n = 0; n < 3; n++) expect(entries(logic.preBillChecks({ rows, lines: shuffled(r, sorted), ...billday })), `seed ${seed}`).to.deep.equal(expected);
      }
   });

   it('reads only the columns the narrowed load selects', () => {
      const reads = new Set();
      const watch = l => new Proxy(l, { get(target, key, receiver) { if (typeof key === 'string') reads.add(key); return Reflect.get(target, key, receiver); } });
      for (let seed = 1; seed <= 100; seed++) {
         const { rows, lines } = dataset(seed);
         logic.preBillChecks({ rows, lines: lines.map(l => watch(slim(l))), ...billday });
      }
      // last_through and billing_entity_id are fallbacks no load has ever selected (the grid row's work-through date is used).
      const unexpected = [...reads].filter(k => !SLIM_COLUMNS.includes(k) && !['last_through', 'billing_entity_id'].includes(k));
      expect(unexpected).to.deep.equal([]);
      for (const k of ['customer_id', 'entity_id', 'customer_invoice_id', 'is_transaction_billable', 'rule_reasons', 'tracker_reasons', 'customer_job_id',
         'job_entity_id', 'category_entity_id', 'job_label', 'notes', 'transaction_date']) expect(reads.has(k), k).to.equal(true);
   });

   describe('named cases', () => {
      const line = o => ({ transaction_id: 1, customer_id: 7, entity_id: 1, customer_invoice_id: null, is_transaction_billable: true, total_transaction: '100.00',
         quantity: '1.00', transaction_type: 'Time', transaction_date: '2026-11-10', notes: null, customer_job_id: 50, job_entity_id: null,
         category_entity_id: null, job_label: '2025 Tax Return', rule_reasons: [], tracker_reasons: [], ...o });
      const row = (customer, entity, extra = {}) => ({ customer_id: customer, billing_entity_id: entity, lastWorkThrough: '2026-10-31', openDraftId: null, ...extra });
      const both = (rows, lines) => {
         const before = preBillChecksBefore({ rows, lines });
         const after = logic.preBillChecks({ rows, lines: lines.map(slim) });
         expect(entries(after)).to.deep.equal(entries(before));
         return after;
      };

      it('an empty account: no clients, and clients with no lines', () => {
         expect(both([], [])).to.deep.equal(new Map());
         expect(both([row(7, 1), row(8, null)], [])).to.deep.equal(new Map([['7:1', { count: 0, codes: [] }], ['8:', { count: 0, codes: [] }]]));
      });

      it('several businesses: the same client has its own codes in each', () => {
         const checks = both([row(7, 1), row(7, 2), row(7, null)], [
            line({ transaction_id: 1, entity_id: 1, rule_reasons: ['Unlisted work'] }),
            line({ transaction_id: 2, entity_id: 2, job_entity_id: 1 }),
            line({ transaction_id: 3, entity_id: null, transaction_date: '2026-10-01' })
         ]);
         expect(checks.get('7:1').codes).to.deep.equal(['unbilled_not_billable_type']);
         expect(checks.get('7:2').codes).to.deep.equal(['wrong_business_job']);
         expect(checks.get('7:').codes).to.deep.equal(['late_work']);
      });

      it('clients that are not listed (inactive or internal) change nothing and have no entry', () => {
         const checks = both([row(7, 1)], [line({ transaction_id: 1, customer_id: 99, rule_reasons: ['Unlisted work'] }), line({ transaction_id: 2, customer_id: 98, job_entity_id: 2 })]);
         expect([...checks.keys()]).to.deep.equal(['7:1']);
         expect(checks.get('7:1')).to.deep.equal({ count: 0, codes: [] });
      });

      it('lines with no job raise neither the wrong-business nor the wrong-year code', () => {
         const checks = both([row(7, 1)], [line({ customer_job_id: null, job_entity_id: 2, category_entity_id: 2, job_label: null, notes: 'work for 2024' })]);
         expect(checks.get('7:1')).to.deep.equal({ count: 0, codes: [] });
      });

      it('held-back (not billable) and locked (already on a statement) lines are ignored', () => {
         const checks = both([row(7, 1)], [
            line({ transaction_id: 1, is_transaction_billable: false, rule_reasons: ['Unlisted work'], job_entity_id: 2, transaction_date: '2026-10-01' }),
            line({ transaction_id: 2, customer_invoice_id: 77, rule_reasons: ['Unlisted work'], job_entity_id: 2, transaction_date: '2026-10-01', notes: 'work for 2024' })
         ]);
         expect(checks.get('7:1')).to.deep.equal({ count: 0, codes: [] });
      });

      it('a year in the notes only counts when the job label is a whole-word year (the narrowed load drops other notes)', () => {
         // '20256 odd' and '2025é x': four digits first, but only the second is a year to the test (/^(\d{4})\b/).
         const wrong = (job_label, notes) => both([row(7, 1)], [line({ job_label, notes })]).get('7:1').codes;
         expect(wrong('2025 Tax Return', 'work for 2024')).to.deep.equal(['wrong_year_job']);
         expect(wrong('2025é x', 'work for 2024')).to.deep.equal(['wrong_year_job']);
         expect(wrong('20256 odd', 'work for 2024')).to.deep.equal([]);
         expect(wrong('Payroll', 'work for 2024')).to.deep.equal([]);
         expect(wrong(null, 'work for 2024')).to.deep.equal([]);
         expect(wrong('2025 Tax Return', 'work for 2025')).to.deep.equal([]);
         expect(wrong('2025 Tax Return', 'work for 2024 and 2025')).to.deep.equal([]);
      });

      it('a scope that already has all four line codes is not tested further and still reports them in the same order', () => {
         const all = [line({ transaction_id: 1, rule_reasons: ['Unlisted work'], job_entity_id: 2, notes: 'work for 2024', transaction_date: '2026-10-01' })];
         const noisy = [...all, ...Array.from({ length: 50 }, (_, i) => line({ transaction_id: 10 + i, rule_reasons: ['Unlisted work'], notes: 'work for 2024' }))];
         const checks = both([row(7, 1, { openDraftId: 4 })], noisy);
         expect(checks.get('7:1')).to.deep.equal({ count: 5, codes: ['unbilled_not_billable_type', 'wrong_business_job', 'wrong_year_job', 'late_work', 'open_draft'] });
      });
   });
});

describe('pre-bill load: the narrowed lines query', () => {
   const period = { billingDate: '2026-11-28', workThroughDate: '2026-11-28' };
   const sqlOf = async (call) => {
      const calls = [];
      await call({ raw: async (sql, bindings) => { calls.push({ sql, bindings }); return { rows: [] }; } });
      return calls[0];
   };

   it('selects exactly the columns the logic reads, in no particular order', async () => {
      const { sql, bindings } = await sqlOf(db => queries.loadPreBillRows(db, 9001, [{ customer_id: 7, billing_entity_id: 1 }], { period }));
      const out = sql.slice(sql.lastIndexOf('SELECT'));
      for (const k of SLIM_COLUMNS) expect(out, k).to.match(new RegExp(`(AS ${k}\\b|\\bl\\.${k}\\b)`));
      for (const k of ['transaction_id', 'total_transaction', 'quantity', 'transaction_type', 'source_timesheet_entry_id', 'tracker_link_entry_ids', 'after_branch', 'in_period']) {
         expect(out, k).to.not.match(new RegExp(`\\b${k}\\b`));
      }
      // No statement-level ORDER BY after the last FROM (the correlated tracker_entry_id lookup keeps its own, inside lines).
      expect(sql.slice(sql.lastIndexOf('FROM resolved l'))).to.not.include('ORDER BY');
      expect(sql).to.not.include('ORDER BY l.customer_id');
      expect(sql).to.include("CASE WHEN t.job_description ~ '^[0-9]{4}' THEN concat_ws(' ', l.detailed_work_description, l.note) END AS notes");
      // Same rows as before: the same filter and bindings, and the set-based joins (no per-row ds2_effective_entity).
      expect(bindings).to.deep.equal([9001, [7], '2026-11-28']);
      expect(sql).to.include('x.customer_invoice_id IS NULL AND x.is_transaction_billable AND (x.transaction_date <= ?');
      expect(sql).to.not.include('ds2_effective_entity(');
   });

   it('leaves loadLines({ unbilledOnly }) as it was: every column, ordered by client, date, transaction', async () => {
      const { sql } = await sqlOf(db => queries.loadLines(db, 9001, [7], { unbilledOnly: true, period }));
      expect(sql).to.include('l.transaction_id, l.customer_id, l.entity_id');
      expect(sql).to.include('l.total_transaction, l.quantity, l.transaction_type');
      expect(sql).to.include('l.source_timesheet_entry_id, NULL::integer[] AS tracker_link_entry_ids, NULL::boolean AS after_branch');
      expect(sql).to.include('concat_ws(\' \', l.detailed_work_description, l.note) AS notes');
      expect(sql).to.not.include("~ '^[0-9]{4}'");
      expect(sql).to.include('ORDER BY l.customer_id, l.transaction_date, l.transaction_id');
   });

   it('returns the rows it is given untouched, with or without the activation table (no after_branch column to mark)', async () => {
      const rows = [{ customer_id: 7, entity_id: 1, customer_invoice_id: null }];
      const db = { raw: async () => ({ rows }) };
      expect(await queries.loadLines(db, 9001, [7], { unbilledOnly: true, detectorsOnly: true, period, installed: false })).to.deep.equal(rows);
      expect(await queries.loadLines(db, 9001, [7], { unbilledOnly: true, period, installed: false })).to.deep.equal([{ ...rows[0], after_branch: false }]);
   });
});
