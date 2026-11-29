'use strict';
/* eslint-disable no-console */
// Pre-bill checks (Create invoices grid): proves the set-based grid load and the codes-only logic pass return
// EXACTLY what the previous implementation returned, and times both.
//
//    node scripts/perf/compare-prebill.js
//
// It runs, in order:
//   1. dataset validation: account 1 has EXPECTED_CLIENTS clients, the grid lists rows and its lines query returns
//      lines (an empty account would otherwise compare "identical" with zero scopes);
//   2. equality, old vs new, inside one repeatable-read snapshot: the grid's rows, then every client x business,
//      lines + statements + checks for BOTH legacy-gate settings;
//   3. a plan check of the new grid lines query (EXPLAIN ANALYZE VERBOSE, read as JSON, never printed): no
//      ds2_effective_entity call at all, and ds2_entity_match evaluated only inside the materialized names CTE,
//      in a single loop over the distinct names;
//   4. timings: the COMPLETE route GET /invoices/createInvoice/AccountsWithBalance/1/:id, called in-process
//      (the real router handler, no socket), 3 warm runs each with the old and the new pre-bill phase swapped
//      in; plus the pre-bill phase alone. The new route must answer 200 in < ROUTE_BUDGET_MS with checks
//      available ('ok') on every row, and its response must deep-equal the old one.
//      routeTimings.phaseBreakdown (report only, not part of the verdict): for every warm run of the NEW route, each
//      phase's start offset and duration, collected through src/utils/phaseTiming (a hook that is a no-op unless this
//      script sets it): internal ids, eligibility, late work, engine (total, per business: queries and calculation),
//      audits, pre-bill checks (load, its two queries, logic, the time the route waited for them), response build.
//      Phases overlap (the route starts each one as soon as its inputs exist), so they do not add up to routeMs.
//      phaseBreakdown.sequentialReference runs a copy of the route as it was before the phases ran concurrently
//      (everything one after the other, eligibility one business at a time) and deep-compares its response with the
//      new route's: responseDeepEqual must be true.
//      The pool has the server's size (src/utils/db.js: PG_POOL_MAX, default 20), so concurrent phases are measured
//      with the connections the server would give them.
//   5. progressive loading (progressiveTimings): RUNS warm rounds of the two-step load the frontend performs, with the
//      new pre-bill modules: the grid route with ?checks=deferred ("deferred grid"), then GET
//      /invoices/createInvoice/preBillChecks/1/0 for its distinct row keys (batches of 500, the route's limit; the
//      grid's X-Billing-Date echoed as ?billingDate=), then the complete grid (no parameter) as the reference. Passes
//      when the deferred grid answers 200 in < ROUTE_BUDGET_MS with every row 'pending', its response minus the checks
//      fields deep-equals the complete grid's, the checks route's key set equals the complete grid's DISTINCT
//      customer:business keys (several rows can share one: eligibility joins active addresses), and for every grid
//      row the route's object for its key is exactly the checks the complete grid put on it (all 'ok').
//
// Target: ONLY the local test database 127.0.0.1:5433/ds2_local (account 1 production copy). Host, port and
// database are fixed below and verified on the connection before any other query; the session is read-only
// (default_transaction_read_only=on) and the database user and password are read from the worktree's .env.local
// at run time. The server reports 5432 when Docker maps host port 5433 to container port 5432, or 5433 when listening there directly.
// Output is counts, booleans and timings only: no client names, notes, record ids, scope keys,
// query plans or credentials.
//
// "old" = verbatim copies (below) of the code as of commit 1df9fbc: loadLines' grid path (with the general
// eligibility it used), loadPreBillRows and preBillChecks with its four line detectors. detectOpenDrafts and
// detectBilldayWriteoffDoubleCredit were not changed and are shared. "new" = the modules in src/.
const fs = require('fs');
const path = require('path');
const util = require('util');
const { performance } = require('perf_hooks');

const root = path.resolve(__dirname, '../..');
const TARGET = Object.freeze({ host: '127.0.0.1', port: 5433, database: 'ds2_local' });
const ACCOUNT = 1;
const RUNS = 3;
const EXPECTED_CLIENTS = 339; // account 1 of the production copy loaded into ds2_local
const ROUTE_BUDGET_MS = 1000;
const POOL_MAX = Number(process.env.PG_POOL_MAX || 20); // the server's pool size (src/utils/db.js)

process.env.NODE_ENV = 'test';
require('../../test/setup'); // test mode, no outbound switches; refuses any non-local socket
require('../../src/utils/auditContext'); // entity scope + search path per query, as in the server

const rules = require('../../src/endpoints/billingRules/line-rules');
const { TRACKER_BUSINESS, TRACKER_RULES, TRACKER_REASON } = require('../../src/endpoints/billingRules/recheck').fragments;
const scope = require('../../src/endpoints/billingEntities/entity-context');
const { billingDateToday } = require('../../src/endpoints/invoice/billingDate');
const { workPeriod } = require('../../src/endpoints/invoice/workPeriod');
const { attachLateWork } = require('../../src/endpoints/invoice/lateWork');
const { findCustomersNeedingInvoices } = require('../../src/endpoints/invoice/invoiceEligibility/invoiceEligibility');
const { loadInternalCustomerIds } = require('../../src/endpoints/timesheets/internal-customers');
const { allowedJob } = require('../../src/endpoints/job/tracker-job-patterns');
const queries = require('../../src/endpoints/accountAudit/explain/explain-queries');
const logic = require('../../src/endpoints/accountAudit/explain/explain-logic');
const phaseTiming = require('../../src/utils/phaseTiming');

// ════════════════════════════════════════════════════════════════════════════════════════════════
// OLD IMPLEMENTATION (verbatim copy, commit 1df9fbc) — explain-queries.js
// ════════════════════════════════════════════════════════════════════════════════════════════════
const old = {};
{
   const ids = list => [...new Set((list || []).map(Number).filter(n => Number.isInteger(n) && n > 0))];
   const asHistory = (rows, column) => rows.map(r => ({ ...r, [column]: false }));

   function eligibility(period, { jobs = 'public.customer_jobs', lineBusiness = false } = {}) {
      if (period === 'any') return { sql: 'true', bindings: [], test: () => true };
      const billingDate = period?.billingDate || billingDateToday();
      const workThroughDate = period?.workThroughDate || billingDate;
      const occurrence = 'EXISTS (SELECT 1 FROM public.recurring_charge_occurrences o WHERE o.transaction_id=x.transaction_id)';
      const date = workThroughDate < billingDate
         ? { sql: `x.transaction_date <= ? AND (x.transaction_date <= ? OR ${occurrence})`, bindings: [billingDate, workThroughDate] }
         : { sql: 'x.transaction_date <= ?', bindings: [workThroughDate] };
      const visible = lineBusiness ? `
                  AND (jj.billing_entity_id IS NULL OR public.ds2_effective_entity(jj.account_id,'customer_jobs',jj.customer_job_id,jj.billing_entity_id)
                     = public.ds2_effective_entity(x.account_id,'customer_transactions',x.transaction_id,x.billing_entity_id))` : '';
      return {
         sql: `(${date.sql}
         AND NOT EXISTS (SELECT 1 FROM public.recurring_charge_occurrences o WHERE o.transaction_id=x.transaction_id AND o.state='skipped')
         AND (EXISTS (SELECT 1 FROM ${jobs} jj JOIN public.customer_job_types jt ON jt.account_id=jj.account_id AND jt.job_type_id=jj.job_type_id
                WHERE jj.account_id=x.account_id AND jj.customer_job_id=x.customer_job_id${visible}) OR ${occurrence}))`,
         bindings: date.bindings
      };
   }

   async function loadLines(db, accountId, customerIds, { entityId = null, unbilledOnly = false, period = null, trackerSince = null, pricePeriod = null, installed = true } = {}) {
      const list = ids(customerIds);
      if (!list.length) return [];
      const eligible = eligibility(period, { lineBusiness: unbilledOnly });
      const priced = period === 'any' && pricePeriod ? eligibility(pricePeriod, { jobs: 'customer_jobs' }) : null;
      const withAudit = !unbilledOnly;
      const { rows } = await db.raw(`
      WITH ${withAudit ? `audited AS (
         SELECT v.entity_id::integer AS transaction_id, (v.after_value->>'source_timesheet_entry_id')::integer AS entry_id
         FROM public.audit_events v
         WHERE v.account_id=? AND v.customer_id = ANY(?::int[]) AND v.entity='customer_transactions' AND v.action='insert'
           AND v.after_value->>'source_timesheet_entry_id' IS NOT NULL
      ), ` : ''}lines AS (
         SELECT x.*, public.ds2_effective_entity(x.account_id,'customer_transactions',
            x.transaction_id,x.billing_entity_id) AS entity_id, src.tracker_entity,
            ${withAudit ? `(SELECT array_agg(DISTINCT e.entry_id ORDER BY e.entry_id) FROM (
               SELECT a.timesheet_entry_id AS entry_id FROM public.ai_category_training_examples a
                  JOIN public.timesheet_entries te ON te.account_id=a.account_id AND te.timesheet_entry_id=a.timesheet_entry_id
                  WHERE a.account_id=x.account_id AND a.transaction_id=x.transaction_id AND a.timesheet_entry_id IS NOT NULL
               UNION SELECT au.entry_id FROM audited au WHERE au.transaction_id=x.transaction_id) e) AS tracker_link_entry_ids`
               : 'NULL::integer[] AS tracker_link_entry_ids'},
            ${withAudit ? `(SELECT CASE WHEN b.since IS NULL THEN true WHEN x.created_at IS NOT NULL THEN x.created_at >= b.since
               ELSE (SELECT bool_or(v.occurred_at >= b.since) FROM public.audit_events v WHERE v.account_id=x.account_id AND v.customer_id=x.customer_id
                  AND v.entity='customer_transactions' AND v.entity_id=x.transaction_id::text AND v.action='insert') END
               FROM (SELECT ?::timestamp AS since) b)` : 'NULL::boolean'} AS after_branch${priced ? `,
            ${priced.sql} AS in_period` : ''}
         FROM public.customer_transactions x ${TRACKER_BUSINESS}
         WHERE x.account_id=? AND x.customer_id = ANY(?::int[])
         ${unbilledOnly ? 'AND x.customer_invoice_id IS NULL AND x.is_transaction_billable AND ' + eligible.sql
            : 'AND (x.customer_invoice_id IS NOT NULL OR ' + eligible.sql + ')'}
      )
      SELECT l.transaction_id, l.customer_id, l.entity_id, l.customer_invoice_id, l.is_transaction_billable,
         l.total_transaction, l.quantity, l.transaction_type, l.transaction_date::date::text AS transaction_date,
         concat_ws(' ', l.detailed_work_description, l.note) AS notes, l.customer_job_id,
         j.billing_entity_id AS job_entity_id, c.billing_entity_id AS category_entity_id, t.job_description AS job_label,
         ${rules.reasons} AS rule_reasons, array_remove(ARRAY[${TRACKER_REASON}], NULL) AS tracker_reasons,
         l.source_timesheet_entry_id, l.tracker_link_entry_ids, l.after_branch${priced ? ', l.in_period' : ''}
      FROM lines l ${rules.joins} ${TRACKER_RULES}
      WHERE true ${entityId == null ? '' : 'AND l.entity_id=?'}
      ORDER BY l.customer_id, l.transaction_date, l.transaction_id`,
      [...(withAudit ? [Number(accountId), list, trackerSince] : []), ...(priced ? priced.bindings : []), Number(accountId), list, ...eligible.bindings, ...(entityId == null ? [] : [Number(entityId)])]);
      return installed ? rows : asHistory(rows, 'after_branch');
   }

   async function loadPreBillRows(db, accountId, rows, { period = null } = {}) {
      const scopes = [...new Map(rows.map(r => [`${r.customer_id}:${r.billing_entity_id ?? ''}`,
         { customer_id: Number(r.customer_id), entity_id: r.billing_entity_id == null ? null : Number(r.billing_entity_id) }])).values()];
      if (!scopes.length) return { lines: [], statements: [], writeoffs: [] };
      return scope.run(null, async () => {
         const lines = await loadLines(db, accountId, scopes.map(s => s.customer_id), { unbilledOnly: true, period });
         const { rows: newest } = await db.raw(`
         SELECT k.customer_id, k.entity_id, s.customer_invoice_id, s.invoice_number, s.invoice_date::text AS invoice_date,
            s.end_date::text AS end_date, s.created_at::text AS created_at_exact, s.total_charges, s.total_write_offs,
            (SELECT COALESCE(sum(t.total_transaction),0) FROM public.customer_transactions t WHERE t.account_id=s.account_id
               AND t.customer_invoice_id=s.customer_invoice_id AND t.is_transaction_billable) AS stamped_lines_total,
            COALESCE((SELECT jsonb_agg(jsonb_build_object('writeoff_id', w.writeoff_id, 'writeoff_amount', w.writeoff_amount,
                  'writeoff_date', w.writeoff_date::text, 'created_at_exact', w.created_at::text))
               FROM customer_writeoffs w WHERE w.account_id=? AND w.customer_id=k.customer_id
                 AND w.billing_entity_id IS NOT DISTINCT FROM k.entity_id
                 AND w.created_at >= s.invoice_date::timestamp AND w.created_at < s.created_at), '[]'::jsonb) AS billday
         FROM jsonb_to_recordset(?::jsonb) AS k(customer_id integer, entity_id integer)
         JOIN LATERAL (
            SELECT i.* FROM customer_invoices i
            WHERE i.account_id=? AND i.customer_id=k.customer_id AND i.billing_entity_id IS NOT DISTINCT FROM k.entity_id
              AND (i.parent_invoice_id IS NULL OR i.parent_invoice_id=i.customer_invoice_id)
            ORDER BY i.invoice_date DESC, i.created_at DESC NULLS LAST, i.customer_invoice_id DESC LIMIT 1
         ) s ON true`, [Number(accountId), JSON.stringify(scopes), Number(accountId)]);
         const statements = newest.map(({ billday, ...s }) => s);
         const writeoffs = newest.flatMap(n => (n.billday || []).map(w => ({ ...w, customer_id: n.customer_id, entity_id: n.entity_id })));
         return { lines, statements, writeoffs };
      });
   }
   Object.assign(old, { loadLines, loadPreBillRows });
}

// ════════════════════════════════════════════════════════════════════════════════════════════════
// OLD IMPLEMENTATION (verbatim copy, commit 1df9fbc) — explain-logic.js preBillChecks and its line detectors
// ════════════════════════════════════════════════════════════════════════════════════════════════
{
   const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
   const num = n => Number(n) || 0;
   const day = d => {
      if (!d) return null;
      if (typeof d === 'string' && /^\d{4}-\d{2}-\d{2}/.test(d)) return d.slice(0, 10);
      const dt = d instanceof Date ? d : new Date(d);
      return Number.isNaN(dt.getTime()) ? null : dt.toISOString().slice(0, 10);
   };
   const scopeOf = r => `${r.customer_id}:${r.entity_id ?? r.billing_entity_id ?? ''}`;
   const scopeParts = r => ({ customerId: Number(r.customer_id), entityId: r.entity_id ?? r.billing_entity_id ?? null });
   const money = n => `$${round2(n).toFixed(2)}`;
   const MAX_REFS = 25;
   const PRE_BILL_CODES = Object.freeze(['unbilled_not_billable_type', 'wrong_business_job', 'wrong_year_job', 'late_work',
      'open_draft', 'billday_writeoff_double_credit']);
   const q = (s, extra = {}) => new URLSearchParams(Object.entries({ customerId: s.customerId,
      ...(s.entityId != null ? { entityId: s.entityId } : {}), ...extra }).map(([k, v]) => [k, String(v)])).toString();
   const FIX = {
      recheck: s => ({ action: 'recheck_not_billable', label: 'Re-check against the billing rules (admin only); it sets these lines not billable', route: `/billing-rules/recheck?${q(s)}` }),
      moveJob: (s, ids) => ({ action: 'move_to_allowed_job', label: 'Move these lines to a job this business may bill', route: `/billing-review?${q(s, { transactionIds: ids.join(',') })}` }),
      voidRebill: (s, ids) => ({ action: 'void_and_rebill', label: 'Void the statement line and rebill it on an allowed job (admin only)', route: `/invoices/corrections?${q(s, { transactionIds: ids.join(',') })}` }),
      yearJob: (s, ids) => ({ action: 'move_to_year_job', label: "Move to the right year's job, or create it", route: `/billing-review?${q(s, { transactionIds: ids.join(',') })}` }),
      lateWork: s => ({ action: 'include_or_write_off', label: 'Include these entries on the next statement or write them off', route: `/work-entries?${q(s, { late: 'true' })}` })
   };
   const build = ({ code, severity, scope: sc, title, explanation, amount = 0, refs = [], fix, stage, affectsNextStatement = false, lines = null }) => {
      const issue = { code, severity, title, explanation, amount: round2(amount), refs: refs.slice(0, MAX_REFS), refCount: refs.length,
         suggestedFix: fix, customerId: sc.customerId, entityId: sc.entityId, ...(stage ? { stage } : {}), affectsNextStatement };
      if (lines) Object.defineProperty(issue, 'groupLines', { value: lines, enumerable: false });
      return issue;
   };
   const groupBy = (rows, keyFn) => {
      const map = new Map();
      for (const r of rows) {
         const k = keyFn(r);
         if (!map.has(k)) map.set(k, []);
         map.get(k).push(r);
      }
      return map;
   };
   const isBilled = l => l.customer_invoice_id != null;
   const isBillable = l => l.is_transaction_billable === true || l.is_transaction_billable === 't' || l.is_transaction_billable === 'true';
   const list = v => (Array.isArray(v) ? v : []);
   const lineRefs = lines => lines.map(l => ({ kind: 'transaction', id: l.transaction_id }));
   const sum = (rows, f) => round2(rows.reduce((n, r) => n + f(r), 0));
   const nextStatementOf = rows => {
      const current = list(rows).filter(l => l.in_period !== false);
      return { lines: current.length, amount: sum(current, l => num(l.total_transaction)) };
   };
   const nextWording = rows => {
      const next = nextStatementOf(rows), total = sum(rows, l => num(l.total_transaction));
      if (next.lines === rows.length) return `would go on the next statement (${money(total)})`;
      if (!next.lines) return `are not on the next statement: none would be priced for the current billing period (${money(total)} in all, billed later)`;
      return `include ${next.lines} that would go on the next statement (${money(next.amount)}); the other ${rows.length - next.lines} (${money(total - next.amount)}) would not be priced for the current billing period`;
   };

   function detectUnbilledNotBillableType(lines) {
      const bad = lines.filter(l => !isBilled(l) && isBillable(l) && (list(l.rule_reasons).length || list(l.tracker_reasons).length));
      return [...groupBy(bad, scopeOf).values()].map(rows => {
         const sc = scopeParts(rows[0]);
         const reasons = [...new Set(rows.flatMap(r => [...list(r.rule_reasons), ...list(r.tracker_reasons)]))].slice(0, 3).join('; ');
         return build({ code: 'unbilled_not_billable_type', severity: 'money', scope: sc, amount: sum(rows, r => num(r.total_transaction)),
            title: `${rows.length} unbilled line(s) are marked billable but the rules say they are not`,
            explanation: `These lines ${nextWording(rows)}, although the business rules say they are not billable (${reasons}).`,
            refs: lineRefs(rows), fix: FIX.recheck(sc), stage: 'unbilled', affectsNextStatement: true, lines: rows });
      });
   }
   function detectWrongBusinessJob(lines) {
      const bad = lines.filter(l => isBillable(l) && l.customer_job_id != null &&
         !allowedJob({ billing_entity_id: l.job_entity_id, category_entity_id: l.category_entity_id }, l.entity_id));
      const out = [];
      for (const rows of groupBy(bad, scopeOf).values()) {
         const sc = scopeParts(rows[0]);
         const unbilled = rows.filter(r => !isBilled(r)), issued = rows.filter(isBilled);
         if (unbilled.length) out.push(build({ code: 'wrong_business_job', severity: 'money', scope: sc, amount: sum(unbilled, r => num(r.total_transaction)),
            title: `${unbilled.length} unbilled line(s) sit on a job that belongs to another business`,
            explanation: `The job (or its category) is owned by a different business than the line, so a statement would show the work under the wrong business. These lines ${nextWording(unbilled)}. Move them to a job this business may bill.`,
            refs: lineRefs(unbilled), fix: FIX.moveJob(sc, unbilled.map(r => r.transaction_id).slice(0, MAX_REFS)), stage: 'unbilled', affectsNextStatement: true, lines: unbilled }));
         if (issued.length) out.push(build({ code: 'wrong_business_job', severity: 'money', scope: sc, amount: sum(issued, r => num(r.total_transaction)),
            title: `${issued.length} billed line(s) were issued on a job that belongs to another business`,
            explanation: 'These lines are already on an issued statement under a job owned by a different business. They cannot be moved; void the line and rebill it on an allowed job.',
            refs: lineRefs(issued), fix: FIX.voidRebill(sc, issued.map(r => r.transaction_id).slice(0, MAX_REFS)), stage: 'issued' }));
      }
      return out;
   }
   const YEAR_IN_TEXT = /\b20\d{2}\b/g;
   const jobYear = label => { const m = /^(\d{4})\b/.exec(label || ''); return m ? m[1] : null; };
   function detectWrongYearJob(lines) {
      const bad = lines.filter(l => {
         if (!isBillable(l) || l.customer_job_id == null) return false;
         const year = jobYear(l.job_label);
         const named = [...new Set(String(l.notes || '').match(YEAR_IN_TEXT) || [])];
         return year && named.length === 1 && named[0] !== year;
      });
      const out = [];
      for (const rows of groupBy(bad, scopeOf).values()) {
         const sc = scopeParts(rows[0]);
         for (const [stage, subset] of [['unbilled', rows.filter(r => !isBilled(r))], ['issued', rows.filter(isBilled)]]) {
            if (!subset.length) continue;
            out.push(build({ code: 'wrong_year_job', severity: stage === 'issued' ? 'record' : 'money', scope: sc, amount: sum(subset, r => num(r.total_transaction)),
               title: `${subset.length} ${stage === 'issued' ? 'billed' : 'unbilled'} line(s) name a different tax year than their job`,
               explanation: 'The notes mention one tax year while the job is for another, so the work may be filed under the wrong year\'s return. Move it to the right year\'s job, or create that job first.',
               refs: lineRefs(subset), fix: FIX.yearJob(sc, subset.map(r => r.transaction_id).slice(0, MAX_REFS)), stage, affectsNextStatement: stage === 'unbilled',
               lines: stage === 'unbilled' ? subset : null }));
         }
      }
      return out;
   }
   function detectLateWork(lines) {
      const late = lines.filter(l => !isBilled(l) && isBillable(l) && l.last_through && day(l.transaction_date) && day(l.transaction_date) <= day(l.last_through));
      return [...groupBy(late, scopeOf).values()].map(rows => {
         const sc = scopeParts(rows[0]);
         const oldest = rows.map(r => day(r.transaction_date)).sort()[0];
         return build({ code: 'late_work', severity: 'money', scope: sc, amount: sum(rows, r => num(r.total_transaction)),
            title: `${rows.length} entr${rows.length === 1 ? 'y' : 'ies'} dated before the last statement's work-through date`,
            explanation: `Work entered after the last statement (through ${day(rows[0].last_through)}; oldest ${oldest}) worth ${money(sum(rows, r => num(r.total_transaction)))} was never billed. Include it on the next statement or write it off.`,
            refs: lineRefs(rows), fix: FIX.lateWork(sc), stage: 'unbilled', affectsNextStatement: true, lines: rows });
      });
   }
   // Unchanged by this change: shared with the current module.
   const { detectOpenDrafts, detectBilldayWriteoffDoubleCredit } = logic;

   function preBillChecks({ rows, lines, statements = [], writeoffs = [], legacyGate = false }) {
      const throughByScope = new Map(rows.map(r => [`${r.customer_id}:${r.billing_entity_id ?? ''}`, r.lastWorkThrough]));
      const withThrough = lines.map(l => ({ ...l, last_through: l.last_through ?? throughByScope.get(scopeOf(l)) ?? null }));
      const drafts = rows.filter(r => r.openDraftId != null).map(r => ({ draft_id: r.openDraftId, customer_id: r.customer_id, billing_entity_id: r.billing_entity_id }));
      const issues = [...detectUnbilledNotBillableType(withThrough), ...detectWrongBusinessJob(withThrough), ...detectWrongYearJob(withThrough),
         ...detectLateWork(withThrough), ...detectOpenDrafts(drafts), ...detectBilldayWriteoffDoubleCredit({ statements, writeoffs, legacyGate })]
         .filter(i => i.affectsNextStatement && PRE_BILL_CODES.includes(i.code));
      const byScope = groupBy(issues, i => `${i.customerId}:${i.entityId ?? ''}`);
      return new Map(rows.map(r => {
         const mine = byScope.get(`${r.customer_id}:${r.billing_entity_id ?? ''}`) || [];
         const codes = PRE_BILL_CODES.filter(c => mine.some(i => i.code === c));
         return [`${r.customer_id}:${r.billing_entity_id ?? ''}`, { count: codes.length, codes }];
      }));
   }
   old.preBillChecks = preBillChecks;
}

// ════════════════════════════════════════════════════════════════════════════════════════════════
// harness
// ════════════════════════════════════════════════════════════════════════════════════════════════
// The current module functions, captured before useForRoute() swaps the module exports.
const NEW = Object.freeze({ loadPreBillRows: queries.loadPreBillRows, preBillChecks: logic.preBillChecks, loadLines: queries.loadLines });
const impl = {
   old: { load: (db, rows, period) => old.loadPreBillRows(db, ACCOUNT, rows, { period }), checks: old.preBillChecks,
      lines: (db, ids, period) => old.loadLines(db, ACCOUNT, ids, { unbilledOnly: true, period }) },
   new: { load: (db, rows, period) => NEW.loadPreBillRows(db, ACCOUNT, rows, { period }), checks: NEW.preBillChecks,
      lines: (db, ids, period) => NEW.loadLines(db, ACCOUNT, ids, { unbilledOnly: true, period }) }
};

// explain-service.preBillChecks calls queries.loadPreBillRows and logic.preBillChecks through the module objects, so
// the route runs the old or the new pre-bill phase depending on what these exports hold. Everything else in the
// route (eligibility, late work, engine, audits, grid) is the current code in both cases: only this phase changed.
function useForRoute(which) {
   queries.loadPreBillRows = which === 'old' ? old.loadPreBillRows : NEW.loadPreBillRows;
   logic.preBillChecks = which === 'old' ? old.preBillChecks : NEW.preBillChecks;
}

function connect() {
   const envPath = path.join(root, '.env.local');
   if (!fs.existsSync(envPath)) throw new Error('.env.local is missing from the worktree root.');
   const env = require('dotenv').parse(fs.readFileSync(envPath));
   if (!env.DATABASE_USER) throw new Error('.env.local defines no DATABASE_USER.');
   return require('knex')({ client: 'pg', pool: { min: 0, max: POOL_MAX },
      connection: { ...TARGET, user: env.DATABASE_USER, password: env.DATABASE_PASSWORD, ssl: false,
         options: '-c default_transaction_read_only=on' } });
}

async function verifyTarget(db) {
   const c = db.client.config.connection;
   if (c.host !== TARGET.host || Number(c.port) !== TARGET.port || c.database !== TARGET.database) throw new Error('Refusing: connection is not the local test database.');
   const { rows: [s] } = await db.raw("SELECT current_database() AS db, inet_server_port() AS port, current_setting('default_transaction_read_only') AS ro");
   if (s.db !== TARGET.database || ![5432, 5433].includes(Number(s.port)) || s.ro !== 'on') throw new Error('Refusing: server reports an unexpected database, port or a writable session.');
}

const same = (a, b) => util.isDeepStrictEqual(a, b);
const mapPairs = m => [...m.entries()];

/** Compare old vs new on one set of grid rows inside ONE repeatable-read snapshot (the DB is shared). */
async function compare(db, label, rows, period) {
   return db.transaction(async trx => {
      const loaded = { old: await impl.old.load(trx, rows, period), new: await impl.new.load(trx, rows, period) };
      const out = { label, scopes: new Set(rows.map(r => `${r.customer_id}:${r.billing_entity_id ?? ''}`)).size, lines: {}, statements: {}, checks: {} };
      // Lines: same rows, same columns and values, same order.
      const a = loaded.old.lines, b = loaded.new.lines;
      let lineMismatches = 0; const columns = new Set();
      for (let i = 0; i < Math.max(a.length, b.length); i++) {
         if (same(a[i], b[i])) continue;
         lineMismatches++;
         // Column NAMES only (schema, not data): which output column differs, never which record.
         for (const k of new Set([...Object.keys(a[i] || {}), ...Object.keys(b[i] || {})])) if (!same(a[i] && a[i][k], b[i] && b[i][k])) columns.add(k);
      }
      out.lines = { old: a.length, new: b.length, mismatches: lineMismatches, ...(lineMismatches ? { mismatchedColumns: [...columns] } : {}) };
      out.statements = { old: loaded.old.statements.length, new: loaded.new.statements.length,
         equal: same(loaded.old.statements, loaded.new.statements) && same(loaded.old.writeoffs, loaded.new.writeoffs) };
      // Checks per row, both legacy-gate settings: full old (old lines + old logic) vs full new, plus each half alone.
      for (const legacyGate of [false, true]) {
         const oldChecks = impl.old.checks({ rows, ...loaded.old, legacyGate });
         const newChecks = impl.new.checks({ rows, ...loaded.new, legacyGate });
         const logicOnly = impl.new.checks({ rows, ...loaded.old, legacyGate });
         const mismatchedKeys = [...new Set([...oldChecks.keys(), ...newChecks.keys()])].filter(k => !same(oldChecks.get(k), newChecks.get(k)));
         const codes = {};
         for (const v of newChecks.values()) for (const c of v.codes) codes[c] = (codes[c] || 0) + 1;
         out.checks[`legacyGate=${legacyGate}`] = { scopesCompared: oldChecks.size, keys: newChecks.size, mismatches: mismatchedKeys.length,
            sameOrder: same(mapPairs(oldChecks), mapPairs(newChecks)), logicOnlyEqual: same(mapPairs(oldChecks), mapPairs(logicOnly)),
            scopesWithCodes: [...newChecks.values()].filter(v => v.count).length, codes };
      }
      return out;
   }, { isolationLevel: 'repeatable read' });
}

/** Warm timings of the pre-bill checks phase (load + logic) on the plain pool, as the route runs it. */
async function time(db, which, rows, period) {
   const runOnce = async () => {
      const t0 = performance.now();
      const data = await impl[which].load(db, rows, period);
      const t1 = performance.now();
      impl[which].checks({ rows, ...data, legacyGate: false });
      const t2 = performance.now();
      return { totalMs: +(t2 - t0).toFixed(1), queryMs: +(t1 - t0).toFixed(1), logicMs: +(t2 - t1).toFixed(1), lines: data.lines.length };
   };
   await runOnce(); // warm-up, not reported
   const runs = [];
   for (let i = 0; i < RUNS; i++) runs.push(await runOnce());
   return runs;
}

/**
 * Plan check of the new grid lines query: EXPLAIN (ANALYZE, VERBOSE, FORMAT JSON), read here and reduced to counts;
 * the plan itself is never printed. Passes when no node evaluates ds2_effective_entity, every node that evaluates
 * ds2_entity_match sits inside the "CTE names" subplan, and that subplan ran at most once (one pass over the
 * distinct names; 0 loops = never needed).
 */
async function planCheck(db, gridRows, period) {
   const ids = [...new Set(gridRows.map(r => Number(r.customer_id)))];
   const explain = { raw: (sql, bindings) => db.raw(`EXPLAIN (ANALYZE, VERBOSE, FORMAT JSON) ${sql}`, bindings) };
   const rows = await scope.run(null, () => impl.new.lines(explain, ids, period));
   let doc = rows[0] && rows[0]['QUERY PLAN'];
   if (typeof doc === 'string') doc = JSON.parse(doc);
   const check = { namesCteFound: false, namesCteLoops: null, distinctTrackerNames: null,
      entityMatchNodesInNamesCte: 0, entityMatchNodesElsewhere: 0, effectiveEntityNodes: 0 };
   const mentions = (node, fn) => JSON.stringify(Object.fromEntries(Object.entries(node).filter(([k]) => k !== 'Plans'))).includes(fn);
   const walk = (node, inNames) => {
      const isNames = node['Subplan Name'] === 'CTE names';
      if (isNames) Object.assign(check, { namesCteFound: true, namesCteLoops: node['Actual Loops'], distinctTrackerNames: node['Actual Rows'] });
      const here = inNames || isNames;
      if (mentions(node, 'ds2_entity_match')) { if (here) check.entityMatchNodesInNamesCte++; else check.entityMatchNodesElsewhere++; }
      if (mentions(node, 'ds2_effective_entity')) check.effectiveEntityNodes++;
      for (const child of node.Plans || []) walk(child, here);
   };
   if (doc && doc[0] && doc[0].Plan) walk(doc[0].Plan, false);
   check.ok = check.namesCteFound && check.namesCteLoops != null && check.namesCteLoops <= 1 && check.entityMatchNodesInNamesCte > 0
      && check.entityMatchNodesElsewhere === 0 && check.effectiveEntityNodes === 0;
   return check;
}

// ─── the complete route, in-process ───────────────────────────────────────────────────────────────
// The real handler of GET /invoices/createInvoice/AccountsWithBalance/:accountID/:invoiceID, behind the same
// per-request middleware app.js puts in front of it (auditContext, the account guard, entityContext). Only
// authentication is replaced, by an admin user of account 1. No socket is opened.
const ROUTE = '/createInvoice/AccountsWithBalance/:accountID/:invoiceID';
const CHECKS_ROUTE = '/createInvoice/preBillChecks/:accountID/:userID';
function routeHandler(routePath = ROUTE) {
   const router = require('../../src/endpoints/invoice/invoice-router');
   const layer = router.stack.find(l => l.route && l.route.path === routePath && l.route.methods.get);
   if (!layer) throw new Error(`The ${routePath === ROUTE ? 'AccountsWithBalance' : 'preBillChecks'} route is not registered.`);
   return layer.route.stack[layer.route.stack.length - 1].handle;
}
// Default: the grid route without query parameters (the complete response). `query` adds the request's query string
// values (e.g. { checks: 'deferred' }); `checksRoute` calls GET /createInvoice/preBillChecks/1/0 instead.
async function callRoute(handler, db, { query = {}, checksRoute = false } = {}) {
   const auditContext = require('../../src/utils/auditContext');
   const { enforceAccountId } = require('../../src/endpoints/auth/account-scope');
   const urlPath = checksRoute ? `/createInvoice/preBillChecks/${ACCOUNT}/0` : `/createInvoice/AccountsWithBalance/${ACCOUNT}/0`;
   // The route logs a warning when a phase fails (it never prints data here: the logger is replaced by a counter).
   const warn = console.warn, error = console.error;
   let warnings = 0;
   console.warn = () => { warnings++; }; console.error = () => { warnings++; };
   try {
      const t0 = performance.now();
      const { status, body, headers } = await new Promise((resolve, reject) => {
         let code = 200;
         const headers = {}; // response headers, lower-case names (the grid's X-Billing-Date is echoed to the checks route)
         const setHeader = (k, v) => { if (k && typeof k === 'object') { for (const [n, x] of Object.entries(k)) headers[n.toLowerCase()] = String(x); } else headers[String(k).toLowerCase()] = String(v); };
         const res = { headersSent: false, status(c) { code = c; return res; }, send(b) { res.headersSent = true; resolve({ status: code, body: b, headers }); return res; },
            json(b) { return res.send(b); }, setHeader(k, v) { setHeader(k, v); }, set(k, v) { setHeader(k, v); return res; }, on() { return res; } };
         const req = { method: 'GET', path: urlPath, url: urlPath, originalUrl: `/invoices${urlPath}`,
            params: checksRoute ? { accountID: String(ACCOUNT), userID: '0' } : { accountID: String(ACCOUNT), invoiceID: '0' },
            query: { ...query }, body: {}, headers: {}, user: { user_id: 0, account_id: ACCOUNT, access_level: 'admin' }, app: { get: k => (k === 'db' ? db : undefined) } };
         const fail = err => reject(err || new Error('the route called next()'));
         try {
            auditContext.middleware(req, res, () => enforceAccountId(req, res, () =>
               Promise.resolve(scope.middleware(req, res, () => Promise.resolve(handler(req, res, fail)).catch(reject))).catch(reject), req.params.accountID));
         } catch (err) { reject(err); }
      });
      return { ms: performance.now() - t0, status, body, headers, warnings };
   } finally {
      console.warn = warn; console.error = error;
   }
}
const routeRows = body => (body && body.outstandingBalanceList && body.outstandingBalanceList.activeOutstandingBalancesData
   && body.outstandingBalanceList.activeOutstandingBalancesData.activeOutstandingBalances) || [];
const summarize = r => {
   const rows = routeRows(r.body);
   return { ms: +r.ms.toFixed(1), status: r.status, rows: rows.length, rowsWithChecksOk: rows.filter(x => x.checks && x.checks.status === 'ok').length, warnings: r.warnings };
};

// ─── sequential reference: the route handler as it was before its phases ran concurrently ─────────────────────────
// A copy of the AccountsWithBalance handler at commit 8035b9a: internal ids, eligibility (one business after the
// other, as invoiceEligibility looped then), late work, the engine one business after the other, audits, pre-bill
// checks (loaded by preBillChecks itself), response, each awaited before the next starts. Only used to prove the
// new route's response is identical (phaseBreakdown.sequentialReference); its numbers are never part of the verdict.
async function sequentialHandler(req, res) {
   const auditContext = require('../../src/utils/auditContext');
   const { createGrid, filterGridByColumnName } = require('../../src/utils/gridFunctions');
   const { fetchInitialQueryItems } = require('../../src/endpoints/invoice/createInvoice/createInvoiceQueries');
   const { calculateInvoices } = require('../../src/endpoints/invoice/createInvoice/invoiceCalculations/calculateInvoices');
   const findSequential = async (db, accountID, today, period) => {
      if (auditContext.storage.getStore()?.billingScope && !scope.current()) {
         const rows = []; for (const entity of await scope.entities(db, accountID)) rows.push(...await scope.run(entity.billing_entity_id, () => findCustomersNeedingInvoices(db, accountID, today, period)));
         return rows;
      }
      return findCustomersNeedingInvoices(db, accountID, today, period);
   };
   const db = req.app.get('db');
   const { accountID } = req.params;
   const billingDate = billingDateToday();
   let period;
   try { period = workPeriod(req.query.workThroughDate, billingDate); }
   catch (err) { return res.status(400).send({ status: 400, message: err.message }); }
   let internalIds;
   try {
      internalIds = await loadInternalCustomerIds(db, Number(accountID));
   } catch (e) {
      return res.status(500).send({ status: 500, message: 'Unable to identify internal clients. Refresh before selecting invoices.' });
   }
   let eligibleRows;
   try {
      eligibleRows = await attachLateWork(db, accountID,
         await findSequential(db, accountID, billingDate, period), billingDate);
   } catch (err) {
      return res.status(500).send({ status: 500, message: 'Unable to load billing eligibility.' });
   }
   const activeOutstandingBalances = eligibleRows.filter(c => !internalIds.has(Number(c.customer_id)));
   const internalExcludedCount = new Set(eligibleRows.filter(c => internalIds.has(Number(c.customer_id))).map(c => Number(c.customer_id))).size;
   let invoiceTotalMap = {};
   const creditMap={};
   try {
      const groups=[...new Set(activeOutstandingBalances.map(c=>c.billing_entity_id || null))];
      for(const entityId of groups) await scope.run(entityId,async()=>{
         const invoicesToCreate=activeOutstandingBalances.filter(c=>(c.billing_entity_id || null)===entityId).map(c=>({customer_id:c.customer_id,showWriteOffs:false}));
         const invoiceQueryData=await fetchInitialQueryItems(db,Object.fromEntries(invoicesToCreate.map(c=>[c.customer_id,c])),accountID,{billingDate,...period});
         for(const inv of calculateInvoices(invoicesToCreate,invoiceQueryData)){const key=`${inv.customer_id}:${entityId || ''}`;invoiceTotalMap[key]=Number(inv.invoiceTotal || 0);creditMap[key]={held_credit_available:inv.heldCreditAvailable,held_credit_applied:inv.heldCreditApplied,pre_credit_total:inv.preCreditInvoiceTotal};}
      });
   } catch (e) {
      return res.status(500).send({ status: 500, message: 'Unable to calculate statement balances. Refresh before selecting invoices.' });
   }
   const balancesWithTotals = activeOutstandingBalances.map(c => ({
      ...c,...creditMap[`${c.customer_id}:${c.billing_entity_id || ''}`],
      invoice_total: invoiceTotalMap[`${c.customer_id}:${c.billing_entity_id || ''}`] ?? 0,
      is_credit_statement: Number(invoiceTotalMap[`${c.customer_id}:${c.billing_entity_id || ''}`]) < 0
   }));
   const customerIds = balancesWithTotals.map(c => c.customer_id);
   let lastAuditMap = {};
   try {
      const latestAudits = await db('account_audits')
         .select(db.raw('DISTINCT ON (customer_id, billing_entity_id) customer_id, billing_entity_id, created_at AS last_audit_at, audit_balance AS last_audit_balance, app_invoice_total AS last_app_invoice_total'))
         .where('account_id', accountID)
         .whereIn('customer_id', customerIds)
         .where('status', 'completed')
         .orderByRaw('customer_id, billing_entity_id, created_at DESC');
      lastAuditMap = latestAudits.reduce((map, a) => ({ ...map, [`${a.customer_id}:${a.billing_entity_id || ''}`]: a }), {});
   } catch (e) {
      console.warn('[AccountsWithBalance] audit lookup failed:', e.message);
   }
   let checksMap = new Map(), checksAvailable = true;
   try {
      checksMap = await require('../../src/endpoints/accountAudit/explain/explain-service').preBillChecks(db, accountID, balancesWithTotals, { period });
   } catch (e) {
      checksAvailable = false;
      console.warn('[AccountsWithBalance] pre-bill checks failed:', e.message);
   }
   const known = row => [...(row.openDraftId != null ? ['open_draft'] : []), ...(Number(row.lateCount) > 0 ? ['late_work'] : [])];
   const checksFor = row => {
      if (!checksAvailable) { const codes = known(row); return { count: codes.length, codes, status: 'unavailable' }; }
      return { ...(checksMap.get(`${row.customer_id}:${row.billing_entity_id ?? ''}`) || { count: 0, codes: [] }), status: 'ok' };
   };
   const balancesWithAudits = balancesWithTotals.map(c => {
      const a = lastAuditMap[`${c.customer_id}:${c.billing_entity_id || ''}`];
      const passed = a && a.last_app_invoice_total != null && a.last_audit_balance != null &&
         Math.abs(Number(a.last_audit_balance) - Number(a.last_app_invoice_total)) < 0.01;
      return { ...c, last_audit_at: passed ? a.last_audit_at : null, checks: checksFor(c) };
   });
   const fullGrid = createGrid(balancesWithAudits);
   const activeOutstandingBalancesData = {
      activeOutstandingBalances: balancesWithAudits,
      internalExcludedCount,
      grid: filterGridByColumnName(fullGrid, [
         'billing_entity_id', 'billing_entity_name', 'entity_key', 'customer_id', 'business_name', 'customer_name', 'display_name',
         'write_off_count', 'retainer_event_count', 'outstanding_invoice_total', 'billable_transactions_total',
         'lastWorkThrough', 'lateCount', 'lateAmount', 'lateOldestDate', 'lateAlert', 'openDraftId',
         'invoice_total', 'is_credit_statement', 'last_audit_at', 'last_invoice_number', 'last_invoice_date', 'billed_today', 'checks'
      ])
   };
   res.send({ outstandingBalanceList: { activeOutstandingBalancesData }, message: 'Successfully retrieved balance.', status: 200 });
}

// ─── phase breakdown of one NEW route run (src/utils/phaseTiming events), counts and ms only ─────────────────────
const r1 = n => +n.toFixed(1);
function phaseSummary(events) {
   const route = events.find(e => e.name === 'route');
   const t0 = route ? route.start : Math.min(...events.map(e => e.start));
   const one = name => { const e = events.find(x => x.name === name); return e ? { startMs: r1(e.start - t0), ms: r1(e.ms) } : null; };
   const all = name => events.filter(x => x.name === name).sort((a, b) => a.start - b.start)
      .map(e => ({ clients: e.info && Number.isInteger(e.info.clients) ? e.info.clients : null, startMs: r1(e.start - t0), ms: r1(e.ms) }));
   const load = one('preBill.load'), logicPhase = one('preBill.logic'), waited = one('preBill');
   return {
      routeMs: route ? r1(route.ms) : null,
      internalIds: one('internalIds'),
      eligibility: one('eligibility'),
      lateWork: one('lateWork'),
      engine: { total: one('engine'), perBusinessQueries: all('engine.business'), perBusinessCalculate: all('engine.calculate') },
      audits: one('audits'),
      preBill: {
         // From the start of the load to the end of the logic; the load overlaps late work, the engine and the audits.
         wallMs: load && logicPhase ? r1(logicPhase.startMs + logicPhase.ms - load.startMs) : null,
         load, queries: { lines: one('preBill.lines'), statements: one('preBill.statements') }, logic: logicPhase,
         // How long the route itself waited at the pre-bill step (after the engine and the audits were in).
         routeWait: waited
      },
      response: one('response')
   };
}

/** Calls the route with the phase hook set; returns the call result and the phase events of that call only. */
async function callRouteWithPhases(handler, db, options) {
   const events = [];
   phaseTiming.hooks.onPhase = e => { events.push(e); };
   try { return { r: await callRoute(handler, db, options), events }; } finally { phaseTiming.hooks.onPhase = null; }
}

/** Warm timings of the complete route: one warm-up each, then RUNS rounds alternating old and new. */
async function timeRoute(db) {
   const handler = routeHandler();
   const runs = { old: [], new: [] }, last = {}, phases = [];
   const reference = { ms: [], warnings: 0 };
   try {
      for (const which of ['old', 'new']) { useForRoute(which); await callRoute(handler, db); } // warm-up, not reported
      for (let i = 0; i < RUNS; i++) {
         for (const which of ['old', 'new']) {
            useForRoute(which);
            const { r, events } = which === 'new' ? await callRouteWithPhases(handler, db) : { r: await callRoute(handler, db), events: null };
            runs[which].push(summarize(r));
            last[which] = r.body;
            if (events) phases.push(phaseSummary(events));
         }
      }
      // Sequential reference, with the current (new) pre-bill modules: one warm-up, then RUNS runs.
      useForRoute('new');
      await callRoute(sequentialHandler, db);
      for (let i = 0; i < RUNS; i++) {
         const r = await callRoute(sequentialHandler, db);
         reference.ms.push(r1(r.ms));
         reference.warnings += r.warnings;
         reference.status = r.status;
         last.reference = r.body;
      }
   } finally {
      useForRoute('new');
   }
   const phaseBreakdown = { note: 'NEW route, each warm run: phase start offset and duration, ms; phases overlap, so they do not add up to routeMs',
      poolMax: POOL_MAX, runs: phases,
      sequentialReference: { note: 'the route as before (every phase awaited in turn), warm, ms; report only',
         ms: reference.ms, status: reference.status, warnings: reference.warnings,
         responseRows: routeRows(last.reference).length, responseDeepEqual: same(last.reference, last.new) } };
   const a = routeRows(last.old), b = routeRows(last.new);
   let rowChecksMismatches = 0;
   for (let i = 0; i < Math.max(a.length, b.length); i++) if (!same(a[i] && a[i].checks, b[i] && b[i].checks)) rowChecksMismatches++;
   const newOk = runs.new.every(r => r.status === 200 && r.rows > 0 && r.rowsWithChecksOk === r.rows && r.warnings === 0 && r.ms < ROUTE_BUDGET_MS);
   return { note: `complete route, in-process, warm, ms (budget ${ROUTE_BUDGET_MS})`, old: runs.old, new: runs.new,
      responseRows: { old: a.length, new: b.length }, rowChecksMismatches, responsesDeepEqual: same(last.old, last.new),
      newUnderBudgetWithChecks: newOk, ok: newOk && rowChecksMismatches === 0 && same(last.old, last.new), phaseBreakdown };
}

// ─── progressive loading: AccountsWithBalance?checks=deferred, then GET /createInvoice/preBillChecks ──────────────
const CHECKS_BATCH = 500; // the checks route's row limit (createInvoice/gridChecks.js MAX_CHECK_ROWS)
const stripChecks = body => {
   const copy = JSON.parse(JSON.stringify(body || {}));
   const data = copy.outstandingBalanceList && copy.outstandingBalanceList.activeOutstandingBalancesData;
   if (data) for (const r of [...(data.activeOutstandingBalances || []), ...((data.grid && data.grid.rows) || [])]) delete r.checks;
   return copy;
};
// The checks key of a grid row. Several grid rows can share one (eligibility joins active customer addresses); the
// checks route answers each key once.
const rowKey = r => `${r.customer_id}:${r.billing_entity_id ?? ''}`;
const distinctKeys = rows => [...new Set(rows.map(rowKey))];
/**
 * The checks route for every distinct row key of a grid response (as the frontend sends them), in batches of
 * CHECKS_BATCH, echoing the grid response's X-Billing-Date as ?billingDate=. Batches run one after the other
 * (callRoute swaps console.warn per call, so concurrent calls would interleave that swap); with more than one batch
 * the time is therefore an upper bound of what a frontend sending them concurrently would see.
 */
async function callChecksFor(handler, db, rows, billingDate) {
   const unique = [], seen = new Set();
   for (const r of rows) if (!seen.has(rowKey(r))) { seen.add(rowKey(r)); unique.push(r); }
   const batches = [];
   for (let i = 0; i < unique.length; i += CHECKS_BATCH) batches.push(unique.slice(i, i + CHECKS_BATCH));
   const t0 = performance.now();
   const results = [];
   for (const b of batches) {
      results.push(await callRoute(handler, db, { checksRoute: true, query: { billingDate,
         customerIds: b.map(r => r.customer_id).join(','), entityIds: b.map(r => (r.billing_entity_id == null ? '' : r.billing_entity_id)).join(',') } }));
   }
   const checksByRow = {};
   for (const r of results) Object.assign(checksByRow, (r.body && r.body.checksByRow) || {});
   return { ms: performance.now() - t0, batches: batches.length, statuses: [...new Set(results.map(r => r.status))],
      warnings: results.reduce((n, r) => n + r.warnings, 0), checksByRow,
      // Every batch's X-Billing-Date, in batch order (undefined when a batch sent none).
      billingDates: results.map(r => r.headers && r.headers['x-billing-date']) };
}
/**
 * Warm timings of the two-step load, with the NEW pre-bill modules: one warm-up, then RUNS rounds of
 *   deferred grid (?checks=deferred) -> checks route for its rows -> complete grid (no parameter, the reference).
 * Passes when every deferred grid answers 200 in < ROUTE_BUDGET_MS with every row 'pending' and no warning, its
 * response minus the checks fields deep-equals the complete grid's, and the checks route answers 200 for every row
 * with exactly the checks object the complete grid put on that row ('ok' on every row).
 */
async function timeProgressive(db) {
   const grid = routeHandler(), checks = routeHandler(CHECKS_ROUTE);
   const deferredQuery = { query: { checks: 'deferred' } };
   const runs = [], phases = [];
   useForRoute('new');
   const gridDate = r => r.headers && r.headers['x-billing-date'];
   { const warm = await callRoute(grid, db, deferredQuery); await callChecksFor(checks, db, routeRows(warm.body), gridDate(warm)); await callRoute(grid, db); }
   let deferredBodiesEqual = true, rowChecksMismatches = 0, missingRows = 0, allPending = true, allOk = true, billingDatesSame = true;
   for (let i = 0; i < RUNS; i++) {
      const { r: deferred, events } = await callRouteWithPhases(grid, db, deferredQuery);
      phases.push(phaseSummary(events));
      const deferredRows = routeRows(deferred.body);
      const step2 = await callChecksFor(checks, db, deferredRows, gridDate(deferred));
      const full = await callRoute(grid, db);
      const fullRows = routeRows(full.body);
      if (!same(stripChecks(deferred.body), stripChecks(full.body))) deferredBodiesEqual = false;
      // A run straddling billing midnight would legitimately 409 (the frontend reloads); it is reported, not hidden.
      // Deferred grid, every checks batch and the complete grid must all carry the same, present X-Billing-Date.
      const runDates = [gridDate(deferred), ...step2.billingDates, gridDate(full)];
      if (!runDates[0] || step2.billingDates.length !== step2.batches || runDates.some(d => d !== runDates[0])) billingDatesSame = false;
      if (!deferredRows.every(x => x.checks && x.checks.status === 'pending')) allPending = false;
      // Per grid row: the checks route's object for the row's key equals the checks the complete grid put on that row.
      for (const row of fullRows) {
         const got = step2.checksByRow[rowKey(row)];
         if (got === undefined) { missingRows++; continue; }
         if (!same(got, row.checks)) rowChecksMismatches++;
         if (got.status !== 'ok') allOk = false;
      }
      // Per key: the route answers exactly the distinct keys of the complete grid (rows sharing a key count once).
      const fullKeys = distinctKeys(fullRows), gotKeys = Object.keys(step2.checksByRow);
      const keySetEqual = gotKeys.length === fullKeys.length && fullKeys.every(k => Object.prototype.hasOwnProperty.call(step2.checksByRow, k));
      runs.push({ deferredGrid: summarize(deferred), checksRoute: { ms: r1(step2.ms), batches: step2.batches, statuses: step2.statuses,
         keys: gotKeys.length, gridDistinctKeys: fullKeys.length, keySetEqual, warnings: step2.warnings, billingDates: [...new Set(step2.billingDates)] },
         twoStepMs: r1(deferred.ms + step2.ms), fullGrid: summarize(full) });
   }
   const deferredOk = runs.every(r => r.deferredGrid.status === 200 && r.deferredGrid.rows > 0 && r.deferredGrid.warnings === 0 && r.deferredGrid.ms < ROUTE_BUDGET_MS);
   const checksOk = runs.every(r => r.checksRoute.statuses.length === 1 && r.checksRoute.statuses[0] === 200 && r.checksRoute.warnings === 0
      && r.checksRoute.keySetEqual);
   return { note: `progressive load, in-process, warm, ms (deferred grid budget ${ROUTE_BUDGET_MS}); twoStepMs = deferred grid + checks route, one after the other`,
      runs, deferredPhaseBreakdown: phases, deferredBodiesEqualExceptChecks: deferredBodiesEqual, deferredRowsAllPending: allPending,
      checksRouteMissingRows: missingRows, checksRouteRowMismatches: rowChecksMismatches, checksRouteAllOk: allOk,
      deferredUnderBudget: deferredOk, checksRouteOk: checksOk, billingDateHeaderSameAcrossRequests: billingDatesSame,
      ok: deferredOk && checksOk && deferredBodiesEqual && allPending && missingRows === 0 && rowChecksMismatches === 0 && allOk && billingDatesSame };
}

async function main() {
   const db = connect();
   const result = { target: `${TARGET.host}:${TARGET.port}/${TARGET.database}`, account: ACCOUNT };
   try {
      await verifyTarget(db);
      const billingDate = billingDateToday();
      const period = workPeriod(undefined, billingDate);
      result.period = period;

      // A) The rows the route actually checks: eligibility + late work, internal clients left out (invoice-router).
      const gridRows = await scope.run(null, async () => {
         const internal = await loadInternalCustomerIds(db, ACCOUNT);
         const eligible = await attachLateWork(db, ACCOUNT, await findCustomersNeedingInvoices(db, ACCOUNT, billingDate, period), billingDate);
         return eligible.filter(c => !internal.has(Number(c.customer_id)));
      });

      // B) Every client x every business of the account (and "no business"), whether or not it is eligible today.
      // A scope the grid lists keeps its own work-through date and draft; any other gets a fixed earlier date so the
      // late-work detector is exercised everywhere.
      const customers = (await db.raw('SELECT customer_id FROM public.customers WHERE account_id=? ORDER BY customer_id', [ACCOUNT])).rows.map(r => r.customer_id);
      const entities = (await db.raw('SELECT billing_entity_id FROM public.billing_entities WHERE account_id=? ORDER BY billing_entity_id', [ACCOUNT])).rows.map(r => r.billing_entity_id);
      const byKey = new Map(gridRows.map(r => [`${r.customer_id}:${r.billing_entity_id ?? ''}`, r]));
      const fallback = new Date(Date.parse(billingDate + 'T00:00:00Z') - 45 * 864e5).toISOString().slice(0, 10);
      const everyRows = customers.flatMap(c => [...entities, null].map(e => {
         const g = byKey.get(`${c}:${e ?? ''}`);
         return { customer_id: c, billing_entity_id: e, lastWorkThrough: g ? g.lastWorkThrough : fallback, openDraftId: g ? g.openDraftId : null };
      }));
      result.counts = { clients: customers.length, businesses: entities.length, gridRows: gridRows.length, everyScopeRows: everyRows.length };

      // 1) The dataset must be the one the proof is about: zero scopes would compare "identical" trivially.
      const datasetProblems = [];
      if (customers.length !== EXPECTED_CLIENTS) datasetProblems.push(`expected ${EXPECTED_CLIENTS} clients for account ${ACCOUNT}, found ${customers.length}`);
      if (!gridRows.length) datasetProblems.push('the grid lists no rows for account 1 today');
      if (datasetProblems.length) throw new Error(`Refusing: not the expected dataset (${datasetProblems.join('; ')}).`);

      // 2) Equality, both legacy-gate settings.
      result.equality = [await compare(db, 'grid rows (route input)', gridRows, period), await compare(db, 'every client x business', everyRows, period)];
      if (!result.equality[0].lines.old) throw new Error('Refusing: the grid lines query returned no lines for account 1 (nothing to compare).');

      // 3) The new grid lines query's plan, reduced to counts.
      result.planCheck = await planCheck(db, gridRows, period);

      // 4) Timings: the complete route (the endpoint budget), then the pre-bill phase alone (breakdown).
      result.routeTimings = await timeRoute(db);
      // 5) Progressive loading: deferred grid + checks route, against the complete grid.
      result.progressiveTimings = await timeProgressive(db);
      result.preBillPhaseTimings = { note: 'pre-bill checks phase only = loadPreBillRows + preBillChecks, grid rows, warm, ms',
         old: await time(db, 'old', gridRows, period), new: await time(db, 'new', gridRows, period) };
   } finally {
      useForRoute('new');
      await db.destroy();
   }
   const failures = [
      ...result.equality.flatMap(e => [e.lines.mismatches, e.lines.old !== e.lines.new ? 1 : 0, e.statements.equal ? 0 : 1,
         ...Object.values(e.checks).flatMap(c => [c.mismatches, c.scopesCompared > 0 ? 0 : 1, c.sameOrder ? 0 : 1, c.logicOnlyEqual ? 0 : 1])]),
      result.planCheck.ok ? 0 : 1,
      result.routeTimings.ok ? 0 : 1,
      result.progressiveTimings.ok ? 0 : 1
   ].reduce((n, x) => n + x, 0);
   result.summary = {
      scopesCompared: Object.fromEntries(result.equality.map(e => [e.label, Object.fromEntries(Object.entries(e.checks).map(([g, c]) => [g, { scopes: c.scopesCompared, mismatches: c.mismatches }]))])),
      lineMismatches: result.equality.reduce((n, e) => n + e.lines.mismatches, 0),
      planCheck: result.planCheck.ok, route: result.routeTimings.ok, progressive: result.progressiveTimings.ok
   };
   result.verdict = failures ? `FAIL (${failures} failing checks)` : 'IDENTICAL, plan ok, route under budget, progressive load ok';
   console.log(JSON.stringify(result, null, 2));
   if (failures) process.exitCode = 1;
}

main().then(() => process.exit(), err => {
   // The message only: an error object from the driver may carry query text and bound values.
   console.error(`compare-prebill failed: ${err && err.message}`);
   process.exit(1);
});
