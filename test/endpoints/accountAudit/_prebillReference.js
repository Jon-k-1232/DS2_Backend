'use strict';
// FROZEN REFERENCE. Not a test and not used by the application.
// The Create invoices pre-bill checks as they were BEFORE the set-based grid load and the codes-only logic pass
// (verbatim from the "old" blocks of scripts/perf/compare-prebill.js, commit 1df9fbc):
//   - preBillChecksBefore: builds every detector's full issue (titles, explanations, refs, groups), then reduces them
//     to { count, codes } per client + business;
//   - loadPreBillRowsBefore: the lines query that calls public.ds2_effective_entity (three times per row, plus the
//     tracker business) and selects every column, ordered by client, date, transaction.
// Used by prebill-equivalence.spec.js (no database) and the integration spec (Postgres) to prove the current code
// returns the same checks. Do not "fix" or modernize it; its job is to stay what the code used to be.
const rules = require('../../../src/endpoints/billingRules/line-rules');
const { TRACKER_BUSINESS, TRACKER_RULES, TRACKER_REASON } = require('../../../src/endpoints/billingRules/recheck').fragments;
const scope = require('../../../src/endpoints/billingEntities/entity-context');
const { billingDateToday } = require('../../../src/endpoints/invoice/billingDate');
const { allowedJob } = require('../../../src/endpoints/job/tracker-job-patterns');
// Unchanged by the work this reference guards: shared with the current module.
const { detectOpenDrafts, detectBilldayWriteoffDoubleCredit } = require('../../../src/endpoints/accountAudit/explain/explain-logic');

// ── logic ───────────────────────────────────────────────────────────────────────────────────────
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

function preBillChecksBefore({ rows, lines, statements = [], writeoffs = [], legacyGate = false }) {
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

// ── load ────────────────────────────────────────────────────────────────────────────────────────
const ids = list2 => [...new Set((list2 || []).map(Number).filter(n => Number.isInteger(n) && n > 0))];

function eligibilityBefore(period) {
   const billingDate = period?.billingDate || billingDateToday();
   const workThroughDate = period?.workThroughDate || billingDate;
   const occurrence = 'EXISTS (SELECT 1 FROM public.recurring_charge_occurrences o WHERE o.transaction_id=x.transaction_id)';
   const date = workThroughDate < billingDate
      ? { sql: `x.transaction_date <= ? AND (x.transaction_date <= ? OR ${occurrence})`, bindings: [billingDate, workThroughDate] }
      : { sql: 'x.transaction_date <= ?', bindings: [workThroughDate] };
   const visible = `
                  AND (jj.billing_entity_id IS NULL OR public.ds2_effective_entity(jj.account_id,'customer_jobs',jj.customer_job_id,jj.billing_entity_id)
                     = public.ds2_effective_entity(x.account_id,'customer_transactions',x.transaction_id,x.billing_entity_id))`;
   return {
      sql: `(${date.sql}
         AND NOT EXISTS (SELECT 1 FROM public.recurring_charge_occurrences o WHERE o.transaction_id=x.transaction_id AND o.state='skipped')
         AND (EXISTS (SELECT 1 FROM public.customer_jobs jj JOIN public.customer_job_types jt ON jt.account_id=jj.account_id AND jt.job_type_id=jj.job_type_id
                WHERE jj.account_id=x.account_id AND jj.customer_job_id=x.customer_job_id${visible}) OR ${occurrence}))`,
      bindings: date.bindings
   };
}

async function loadUnbilledLinesBefore(db, accountId, customerIds, { period = null } = {}) {
   const customers = ids(customerIds);
   if (!customers.length) return [];
   const eligible = eligibilityBefore(period);
   const { rows } = await db.raw(`
      WITH lines AS (
         SELECT x.*, public.ds2_effective_entity(x.account_id,'customer_transactions',
            x.transaction_id,x.billing_entity_id) AS entity_id, src.tracker_entity,
            NULL::integer[] AS tracker_link_entry_ids,
            NULL::boolean AS after_branch
         FROM public.customer_transactions x ${TRACKER_BUSINESS}
         WHERE x.account_id=? AND x.customer_id = ANY(?::int[])
         AND x.customer_invoice_id IS NULL AND x.is_transaction_billable AND ${eligible.sql}
      )
      SELECT l.transaction_id, l.customer_id, l.entity_id, l.customer_invoice_id, l.is_transaction_billable,
         l.total_transaction, l.quantity, l.transaction_type, l.transaction_date::date::text AS transaction_date,
         concat_ws(' ', l.detailed_work_description, l.note) AS notes, l.customer_job_id,
         j.billing_entity_id AS job_entity_id, c.billing_entity_id AS category_entity_id, t.job_description AS job_label,
         ${rules.reasons} AS rule_reasons, array_remove(ARRAY[${TRACKER_REASON}], NULL) AS tracker_reasons,
         l.source_timesheet_entry_id, l.tracker_link_entry_ids, l.after_branch
      FROM lines l ${rules.joins} ${TRACKER_RULES}
      WHERE true
      ORDER BY l.customer_id, l.transaction_date, l.transaction_id`,
   [Number(accountId), customers, ...eligible.bindings]);
   return rows;
}

async function loadPreBillRowsBefore(db, accountId, rows, { period = null } = {}) {
   const scopes = [...new Map(rows.map(r => [`${r.customer_id}:${r.billing_entity_id ?? ''}`,
      { customer_id: Number(r.customer_id), entity_id: r.billing_entity_id == null ? null : Number(r.billing_entity_id) }])).values()];
   if (!scopes.length) return { lines: [], statements: [], writeoffs: [] };
   return scope.run(null, async () => {
      const lines = await loadUnbilledLinesBefore(db, accountId, scopes.map(s => s.customer_id), { period });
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

// ── what the narrowed load sends ────────────────────────────────────────────────────────────────
// The current pre-bill load (explain-queries gridLines, detectorsOnly) sends, per line, only the columns the four line
// tests read, and `notes` only when the job label starts with four digits (SQL: CASE WHEN label ~ '^[0-9]{4}' THEN ... END).
// `slim` projects a row of the reference's full query to exactly that, so the two loads can be compared row for row.
const SLIM_COLUMNS = ['customer_id', 'entity_id', 'customer_invoice_id', 'is_transaction_billable', 'transaction_date', 'notes',
   'customer_job_id', 'job_entity_id', 'category_entity_id', 'job_label', 'rule_reasons', 'tracker_reasons'];
const slim = l => Object.fromEntries(SLIM_COLUMNS.map(k => [k, k === 'notes' && !/^[0-9]{4}/.test(l.job_label ?? '') ? null : l[k]]));

module.exports = { preBillChecksBefore, loadPreBillRowsBefore, loadUnbilledLinesBefore, SLIM_COLUMNS, slim };
