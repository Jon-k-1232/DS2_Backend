'use strict';
// Account explainer: pure, deterministic detectors and the timeline builder.
//
// Everything here works on rows that were already loaded (see explain-queries.js),
// for ONE client or for MANY clients at once: detectors group by client + business
// scope key, so the Create invoices grid can check every listed client from the
// same two queries (no per-client loop). No I/O and no AI in this file.
const { finish, mapRows, filterRows } = require('../../../utils/cooperative');
const { allowedJob } = require('../../job/tracker-job-patterns');

const round2 = n => Math.round((Number(n) + Number.EPSILON) * 100) / 100;
const num = n => Number(n) || 0;
// Money compared for equality is compared in integer cents, never as a floating-point dollar difference.
const cents = n => Math.round(num(n) * 100);
const dollars = c => c / 100;
const abs = n => Math.abs(num(n));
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

// Codes that change what the NEXT statement contains or says. Only these show on
// the Create invoices "Checks" chip (spec section 2).
const PRE_BILL_CODES = Object.freeze(['unbilled_not_billable_type', 'wrong_business_job', 'wrong_year_job', 'late_work',
   'open_draft', 'billday_writeoff_double_credit']);

// ── suggested fixes ─────────────────────────────────────────────────────────
// Routes are app (frontend) routes. Admin-only fixes say so in the label.
const q = (scope, extra = {}) => new URLSearchParams(Object.entries({ customerId: scope.customerId,
   ...(scope.entityId != null ? { entityId: scope.entityId } : {}), ...extra }).map(([k, v]) => [k, String(v)])).toString();
const FIX = {
   creditMemo: s => ({ action: 'credit_memo', label: 'Issue a credit memo for these lines (admin only)', route: `/invoices/corrections?${q(s)}` }),
   recheck: s => ({ action: 'recheck_not_billable', label: 'Re-check against the billing rules (admin only); it sets these lines not billable', route: `/billing-rules/recheck?${q(s)}` }),
   moveJob: (s, ids) => ({ action: 'move_to_allowed_job', label: 'Move these lines to a job this business may bill', route: `/billing-review?${q(s, { transactionIds: ids.join(',') })}` }),
   voidRebill: (s, ids) => ({ action: 'void_and_rebill', label: 'Void the statement line and rebill it on an allowed job (admin only)', route: `/invoices/corrections?${q(s, { transactionIds: ids.join(',') })}` }),
   yearJob: (s, ids) => ({ action: 'move_to_year_job', label: "Move to the right year's job, or create it", route: `/billing-review?${q(s, { transactionIds: ids.join(',') })}` }),
   accountant: (s, label) => ({ action: 'accountant_review', label: `${label} (accountant)`, route: `/invoices/corrections?${q(s)}` }),
   repairScript: () => ({ action: 'repair_script', label: 'Accountant: run the documented repair script (scripts/repair-mistagged-payments.js, dry run first)', route: null }),
   lateWork: s => ({ action: 'include_or_write_off', label: 'Include these entries on the next statement or write them off', route: `/work-entries?${q(s, { late: 'true' })}` }),
   noneNeeded: () => ({ action: 'none', label: 'No fix needed for the money; this explains the gap', route: null }),
   openDraft: s => ({ action: 'send_or_discard_draft', label: 'Send or discard the statement waiting for approval', route: `/invoices/drafts?${q(s)}` }),
   audit: s => ({ action: 'open_account_audit', label: 'Open Account audit for this client', route: `/account-audit?${q(s)}` }),
   unlinkedPayments: s => ({ action: 'link_payments', label: 'Apply these payments to a statement', route: `/payments?${q(s)}` }),
   dedupe: s => ({ action: 'delete_duplicate_statement', label: 'Review the same-day statements and delete the duplicate (admin only)', route: `/invoices?${q(s)}` }),
   integrity: s => ({ action: 'explain', label: 'Open Explain this account to fix it, or an admin can acknowledge with a reason', route: `/customers/${s.customerId}/explain?${q(s)}` }),
   awaitCheck: () => ({ action: 'await_integrity_check', label: 'Nothing left to fix: the next integrity check clears this flag, or an admin can acknowledge it with a reason', route: null }),
   // A posting's tracker source cannot be edited after the fact (migration 046: "Work source is immutable"), so
   // the supported repair is to check the entries against the time logged and have an admin acknowledge the flag.
   // The acknowledge route is the API route explain-router registers, with the requester's account and user ids
   // (`requester`); without both ids no route is advertised.
   reviewTrackerSource: (s, ids, flagId = null, requester = null) => ({ action: 'review_and_acknowledge',
      label: 'Check these entries against the time logged in the tracker (the tracker link cannot be re-attached); then an admin acknowledges the flag with a reason (admin only)',
      route: `/work-entries?${q(s, ids.length ? { transactionIds: ids.join(',') } : {})}`,
      ...(flagId != null && requester && positiveId(requester.accountId) && positiveId(requester.userId)
         ? { acknowledge: { method: 'POST', route: `/accountAudit/flags/${flagId}/acknowledge/${Number(requester.accountId)}/${Number(requester.userId)}`, adminOnly: true } } : {}) })
};
function positiveId(v) { return Number.isInteger(Number(v)) && Number(v) > 0; }

// `lines` (optional) is the FULL group of line rows behind a line issue. It is kept off the JSON (not
// enumerable) so the service can split the group by billing period from every line, not from the capped refs.
const build = ({ code, severity, scope, title, explanation, amount = 0, refs = [], refCount = refs.length, fix, stage, affectsNextStatement = false, lines = null }) => {
   const issue = { code, severity, title, explanation, amount: round2(amount), refs: refs.slice(0, MAX_REFS), refCount,
      suggestedFix: fix, customerId: scope.customerId, entityId: scope.entityId, ...(stage ? { stage } : {}), affectsNextStatement };
   if (lines) Object.defineProperty(issue, 'groupLines', { value: lines, enumerable: false });
   return issue;
};

const groupBy = Map.groupBy;
const isBilled = l => l.customer_invoice_id != null;
const isBillable = l => l.is_transaction_billable === true || l.is_transaction_billable === 't' || l.is_transaction_billable === 'true';
const list = v => (Array.isArray(v) ? v : []);
const lineRefs = lines => lines.slice(0, MAX_REFS).map(l => ({ kind: 'transaction', id: l.transaction_id }));
const sum = (rows, f) => round2(rows.reduce((n, r) => n + f(r), 0));

/**
 * What of a FULL group of unbilled lines today's statement would price (in_period, set by the loader; a line
 * without the marker counts). The one calculation behind an issue's nextStatement (explain-service splitByPeriod)
 * and its wording, so the text never quotes the whole group as "on the next statement".
 */
const nextStatementOf = rows => {
   const current = list(rows).filter(l => l.in_period !== false);
   return { lines: current.length, amount: sum(current, l => num(l.total_transaction)) };
};
// "These lines ..." completed from nextStatementOf: all, none, or part of the group goes on the next statement.
const nextWording = rows => {
   const next = nextStatementOf(rows), total = sum(rows, l => num(l.total_transaction));
   if (next.lines === rows.length) return `would go on the next statement (${money(total)})`;
   if (!next.lines) return `are not on the next statement: none would be priced for the current billing period (${money(total)} in all, billed later)`;
   return `include ${next.lines} that would go on the next statement (${money(next.amount)}); the other ${rows.length - next.lines} (${money(total - next.amount)}) would not be priced for the current billing period`;
};

// ── detectors over lines ────────────────────────────────────────────────────
// The line tests of the detectors below. preBillChecks applies the same tests (it only needs which codes a
// scope has, not the issues' wording), so each test is written once.
const unbilledNotBillableLine = l => !isBilled(l) && isBillable(l) && (list(l.rule_reasons).length || list(l.tracker_reasons).length);
const wrongBusinessLine = l => isBillable(l) && l.customer_job_id != null &&
   !allowedJob({ billing_entity_id: l.job_entity_id, category_entity_id: l.category_entity_id }, l.entity_id);

/** billed_not_billable_type: an issued line the current rules (or its tracker's business) say is not billable. */
function* billedNotBillableTypeSteps(lines) {
   // A job can become non-billable after the statement was issued.
   const issuedReasons = l => [...list(l.rule_reasons).filter(reason => !reason.startsWith('Job: ')), ...list(l.tracker_reasons)];
   const bad = yield* filterRows(lines, l => isBilled(l) && isBillable(l) && issuedReasons(l).length);
   return [...groupBy(bad, scopeOf).values()].map(rows => {
      const scope = scopeParts(rows[0]);
      const reasons = [...new Set(rows.flatMap(issuedReasons))].slice(0, 3).join('; ');
      return build({ code: 'billed_not_billable_type', severity: 'money', scope, amount: sum(rows, r => num(r.total_transaction)),
         title: `${rows.length} billed line(s) are not billable under the current rules`,
         explanation: `These lines are already on an issued statement, but the business rules now say they should not be billed (${reasons}). The client may have been charged ${money(sum(rows, r => num(r.total_transaction)))} too much.`,
         refs: lineRefs(rows), refCount: rows.length, fix: FIX.creditMemo(scope), stage: 'issued' });
   });
}

/** unbilled_not_billable_type: an unbilled billable line the rules say is not billable. */
function* unbilledNotBillableTypeSteps(lines) {
   const bad = yield* filterRows(lines, l => unbilledNotBillableLine(l));
   return [...groupBy(bad, scopeOf).values()].map(rows => {
      const scope = scopeParts(rows[0]);
      const reasons = [...new Set(rows.flatMap(r => [...list(r.rule_reasons), ...list(r.tracker_reasons)]))].slice(0, 3).join('; ');
      return build({ code: 'unbilled_not_billable_type', severity: 'money', scope, amount: sum(rows, r => num(r.total_transaction)),
         title: `${rows.length} unbilled line(s) are marked billable but the rules say they are not`,
         explanation: `These lines ${nextWording(rows)}, although the business rules say they are not billable (${reasons}).`,
         refs: lineRefs(rows), refCount: rows.length, fix: FIX.recheck(scope), stage: 'unbilled', affectsNextStatement: true, lines: rows });
   });
}

/** wrong_business_job: a billable line on a job (or job category) not allowed for the line's business. */
function* wrongBusinessJobSteps(lines) {
   const bad = yield* filterRows(lines, l => wrongBusinessLine(l));
   const out = [];
   for (const rows of groupBy(bad, scopeOf).values()) {
      const scope = scopeParts(rows[0]);
      const unbilled = rows.filter(r => !isBilled(r)), issued = rows.filter(isBilled);
      if (unbilled.length) out.push(build({ code: 'wrong_business_job', severity: 'money', scope, amount: sum(unbilled, r => num(r.total_transaction)),
         title: `${unbilled.length} unbilled line(s) sit on a job that belongs to another business`,
         explanation: `The job (or its category) is owned by a different business than the line, so a statement would show the work under the wrong business. These lines ${nextWording(unbilled)}. Move them to a job this business may bill.`,
         refs: lineRefs(unbilled), refCount: unbilled.length, fix: FIX.moveJob(scope, unbilled.slice(0, MAX_REFS).map(r => r.transaction_id)), stage: 'unbilled', affectsNextStatement: true, lines: unbilled }));
      if (issued.length) out.push(build({ code: 'wrong_business_job', severity: 'money', scope, amount: sum(issued, r => num(r.total_transaction)),
         title: `${issued.length} billed line(s) were issued on a job that belongs to another business`,
         explanation: 'These lines are already on an issued statement under a job owned by a different business. They cannot be moved; void the line and rebill it on an allowed job.',
         refs: lineRefs(issued), refCount: issued.length, fix: FIX.voidRebill(scope, issued.slice(0, MAX_REFS).map(r => r.transaction_id)), stage: 'issued' }));
   }
   return out;
}

// The same source text and year pattern the job picker uses for roll-forward.
const YEAR_IN_TEXT = /\b20\d{2}\b/g;
const jobYear = label => { const m = /^(\d{4})\b/.exec(label || ''); return m ? m[1] : null; };

/** wrong_year_job: the notes name exactly one tax year and the job is for a different year. */
const wrongYearLine = l => {
   if (!isBillable(l) || l.customer_job_id == null) return false;
   const year = jobYear(l.job_label);
   // A job label without a year can never match: skip scanning the notes (the result is the same null).
   if (!year) return year;
   const named = [...new Set(String(l.notes || '').match(YEAR_IN_TEXT) || [])];
   return named.length === 1 && named[0] !== year;
};
function* wrongYearJobSteps(lines) {
   const bad = yield* filterRows(lines, l => wrongYearLine(l));
   const out = [];
   for (const rows of groupBy(bad, scopeOf).values()) {
      const scope = scopeParts(rows[0]);
      for (const [stage, subset] of [['unbilled', rows.filter(r => !isBilled(r))], ['issued', rows.filter(isBilled)]]) {
         if (!subset.length) continue;
         out.push(build({ code: 'wrong_year_job', severity: stage === 'issued' ? 'record' : 'money', scope, amount: sum(subset, r => num(r.total_transaction)),
            title: `${subset.length} ${stage === 'issued' ? 'billed' : 'unbilled'} line(s) name a different tax year than their job`,
            explanation: 'The notes mention one tax year while the job is for another, so the work may be filed under the wrong year\'s return. Move it to the right year\'s job, or create that job first.',
            refs: lineRefs(subset), refCount: subset.length, fix: FIX.yearJob(scope, subset.slice(0, MAX_REFS).map(r => r.transaction_id)), stage, affectsNextStatement: stage === 'unbilled',
            lines: stage === 'unbilled' ? subset : null }));
      }
   }
   return out;
}

/** late_work: unbilled billable lines dated on or before the last statement's work-through date. */
// `through`: the last statement's work-through date for the line's scope (the line's own last_through).
const lateAgainst = (l, through) => !isBilled(l) && isBillable(l) && through && day(l.transaction_date) && day(l.transaction_date) <= day(through);
function* lateWorkSteps(lines) {
   const late = yield* filterRows(lines, l => lateAgainst(l, l.last_through));
   return [...groupBy(late, scopeOf).values()].map(rows => {
      const scope = scopeParts(rows[0]);
      const oldest = rows.reduce((first, r) => {
         const date = day(r.transaction_date);
         return date < first ? date : first;
      }, day(rows[0].transaction_date));
      return build({ code: 'late_work', severity: 'money', scope, amount: sum(rows, r => num(r.total_transaction)),
         title: `${rows.length} entr${rows.length === 1 ? 'y' : 'ies'} dated before the last statement's work-through date`,
         explanation: `Work entered after the last statement (through ${day(rows[0].last_through)}; oldest ${oldest}) worth ${money(sum(rows, r => num(r.total_transaction)))} was never billed. Include it on the next statement or write it off.`,
         refs: lineRefs(rows), refCount: rows.length, fix: FIX.lateWork(scope), stage: 'unbilled', affectsNextStatement: true, lines: rows });
   });
}

/** Open prepared/approved draft: the next statement already exists as a draft. */
function detectOpenDrafts(drafts) {
   return list(drafts).map(d => {
      const scope = { customerId: Number(d.customer_id), entityId: d.billing_entity_id ?? d.entity_id ?? null };
      return build({ code: 'open_draft', severity: 'info', scope, title: 'A statement draft is waiting',
         explanation: 'A draft for this client was prepared but not sent or discarded. Finalizing from the grid is blocked for drafts that are waiting; send or discard it first.',
         refs: [{ kind: 'draft', id: d.draft_id }], fix: FIX.openDraft(scope), stage: 'unbilled', affectsNextStatement: true });
   });
}

// ── detectors over statements, write-offs and payments ──────────────────────
// Exact creation order: created_at as text with microseconds (never a JS Date, which keeps
// milliseconds). The billing engine compares created_at inside Postgres the same way.
const createdKey = r => {
   const raw = r && (r.created_at_exact || r.created_at);
   if (!raw) return null;
   if (typeof raw === 'string') {
      const m = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2})(?:\.(\d{1,6}))?/.exec(raw);
      if (m) return `${m[1]} ${m[2]}.${(m[3] || '').padEnd(6, '0')}`;
   }
   const t = new Date(raw).getTime();
   return Number.isNaN(t) ? null : new Date(t).toISOString().replace('T', ' ').replace('Z', '000').slice(0, 26);
};
// First index whose creation key is >= key (or > key for an inclusive upper bound).
function boundary(rows, key, inclusive = false) {
   let lo = 0, hi = rows.length;
   while (lo < hi) {
      const mid = Math.floor((lo + hi) / 2), value = rows[mid].key;
      if (value < key || (inclusive && value === key)) lo = mid + 1;
      else hi = mid;
   }
   return lo;
}

function byCreation(rows) {
   return rows.map((row, index) => ({ row, index, key: createdKey(row) })).filter(r => r.key !== null)
      .sort((a, b) => a.key.localeCompare(b.key));
}
const isStatement = i => !i.parent_invoice_id || Number(i.parent_invoice_id) === Number(i.customer_invoice_id);

// What a statement's own lines add up to, from its stamped lines (set-based loader) or the given lines.
const billableByInvoice = lines => groupBy(lines.filter(l => isBilled(l) && isBillable(l)), l => Number(l.customer_invoice_id));
const stampedTotal = (s, own) => s.stamped_lines_total != null ? num(s.stamped_lines_total) : sum(own, l => num(l.total_transaction));

/**
 * billday_writeoff_double_credit (legacy data). The old engine counted a write-off for the
 * next statement when its CREATION time was on or after the last statement's bill DATE
 * (midnight), while that statement had already netted every write-off created before it.
 * A write-off created on the bill day before the statement (whatever its backdated
 * writeoff_date) therefore reached two statements:
 *   issued  — the first statement credited at least that amount (shown write-offs, or a job
 *             credit folded into its charges: lines minus charges) AND the next statement
 *             credited it again beyond the write-offs created after the first statement;
 *   pending — newest statement, no successor yet. The fixed engine gates on the exact
 *             statement timestamp and does not re-credit, so this only counts toward the
 *             pre-bill checks while `legacyGate` is true (deployments still on the old engine).
 * statements: parent rows (any scope, any order); writeoffs: raw write-off rows with exact created_at.
 */
function detectBilldayWriteoffDoubleCredit({ statements = [], writeoffs = [], lines = [], legacyGate = false }) {
   const out = [];
   const wByScope = groupBy(writeoffs, scopeOf);
   // Credit a statement carries: write-offs shown (or linked) on it plus job credits folded into its charges.
   const byInvoice = statements.some(s => s.stamped_lines_total == null) ? billableByInvoice(lines) : new Map();
   const credited = s => abs(s.total_write_offs) + Math.max(0, stampedTotal(s, byInvoice.get(Number(s.customer_invoice_id)) || []) - num(s.total_charges));
   for (const rows of groupBy(statements.filter(isStatement), scopeOf).values()) {
      const scope = scopeParts(rows[0]);
      const ordered = rows.slice().sort((a, b) => (day(a.invoice_date) || '').localeCompare(day(b.invoice_date) || '') ||
         (createdKey(a) || '').localeCompare(createdKey(b) || '') || a.customer_invoice_id - b.customer_invoice_id);
      const ws = byCreation(wByScope.get(scopeOf(rows[0])) || []);
      const creditedThrough = [0];
      for (const w of ws) creditedThrough.push(creditedThrough.at(-1) + Math.abs(cents(w.row.writeoff_amount)));
      const creditedIn = (start, end) => start < end ? dollars(creditedThrough[end] - creditedThrough[start]) : 0;
      ordered.forEach((s, i) => {
         const gate = `${day(s.invoice_date)} 00:00:00.000000`;
         const issued = createdKey(s);
         if (!issued) return;
         const start = boundary(ws, gate), stop = boundary(ws, issued);
         const billDayTotal = creditedIn(start, stop);
         if (!billDayTotal || credited(s) + 0.005 < billDayTotal) return; // the first statement did not credit it
         const next = ordered[i + 1];
         if (next) {
            const end = createdKey(next);
            const enteredBetween = creditedIn(boundary(ws, issued, true), end ? boundary(ws, end, true) : ws.length);
            if (round2(credited(next) - enteredBetween) + 0.005 < billDayTotal) return; // credited once only
         }
         // Only materialize refs for an actual issue. The displayed order is the
         // source ledger order, which can differ from creation order for backdated rows.
         const refs = ws.slice(start, stop).sort((a, b) => a.index - b.index).slice(0, MAX_REFS)
            .map(w => ({ kind: 'writeoff', id: w.row.writeoff_id }));
         if (next) {
            out.push(build({ code: 'billday_writeoff_double_credit', severity: 'money', scope, amount: billDayTotal, stage: 'issued',
               title: `A bill-day write-off of ${money(billDayTotal)} was credited on two statements`,
               explanation: `${stop - start} write-off(s) entered on ${day(s.invoice_date)} before ${s.invoice_number || 'that statement'} was created were netted into it and credited again on ${next.invoice_number || 'the next statement'} (old billing engine). The client's balance is understated by about ${money(billDayTotal)}.`,
               refs: [...refs, { kind: 'invoice', id: next.customer_invoice_id }], refCount: stop - start + 1,
               fix: FIX.accountant(scope, 'Review with the accountant; suggest a credit memo reversal') }));
         } else {
            out.push(build({ code: 'billday_writeoff_double_credit', severity: legacyGate ? 'money' : 'info', scope, amount: billDayTotal, stage: 'pending',
               affectsNextStatement: legacyGate === true,
               title: `A bill-day write-off of ${money(billDayTotal)} is already inside the latest statement`,
               explanation: `${stop - start} write-off(s) entered on ${day(s.invoice_date)} before ${s.invoice_number || 'the latest statement'} was created are netted into it. ` + (legacyGate
                  ? `This deployment still uses the old write-off gate, so the next statement will credit ${money(billDayTotal)} again unless it is corrected.`
                  : 'The current engine will not credit them again; a pre-fix engine would.'),
               refs, refCount: stop - start, fix: FIX.accountant(scope, 'Check the next draft before sending') }));
         }
      });
   }
   return out;
}

const RECONCILED = /\[reconciled to /;
/**
 * mistagged_payment (legacy): the repair script's test (scripts/repair-mistagged-payments.js).
 * A payment is mis-tagged when the chain it was posted to had ALREADY been rolled into a newer
 * statement at the time the payment was entered: the chain root is dated before the newest parent
 * statement that existed at the payment's own creation time. No marker text is needed (legacy
 * chains carry none, and the writer's marker is `[absorbed_by:INV@date]`), and a payment made
 * before the newer statement existed, or already reconciled by the script, is healthy history.
 * The same chain-at-entry test runs for both signs. The script repairs only receipts (negative
 * amounts); a reversal (positive amount) on an absorbed chain is detected too, but it is listed
 * with an accountant-review fix because the script never applies reversals.
 */
function detectMistaggedPayments({ invoices = [], payments = [] }) {
   const out = [];
   const byId = new Map(invoices.map(i => [Number(i.customer_invoice_id), i]));
   const parentsByScope = groupBy(invoices.filter(i => !i.parent_invoice_id), scopeOf);
   const history = new Map();
   for (const [key, parents] of parentsByScope) {
      let newest = '';
      const ordered = byCreation(parents);
      for (const item of ordered) {
         const date = day(item.row.invoice_date);
         if (date && date > newest) newest = date;
         item.newest = newest;
      }
      history.set(key, ordered);
   }
   const bad = payments.filter(p => {
      if (num(p.payment_amount) === 0 || p.customer_invoice_id == null || RECONCILED.test(p.note || '')) return false;
      const row = byId.get(Number(p.customer_invoice_id));
      const root = row && (row.parent_invoice_id ? byId.get(Number(row.parent_invoice_id)) : row);
      const paidAt = createdKey(p);
      if (!root || paidAt === null) return false;
      const ordered = history.get(scopeOf(root)) || [];
      const atEntry = ordered[boundary(ordered, paidAt, true) - 1]?.newest;
      return !!atEntry && !!day(root.invoice_date) && day(root.invoice_date) < atEntry;
   });
   for (const rows of groupBy(bad, scopeOf).values()) {
      const scope = scopeParts(rows[0]);
      const receipts = rows.filter(p => num(p.payment_amount) < 0), reversals = rows.filter(p => num(p.payment_amount) > 0);
      if (receipts.length) {
         const total = sum(receipts, p => -num(p.payment_amount));
         out.push(build({ code: 'mistagged_payment', severity: 'money', scope, amount: total, stage: 'issued',
            title: `${receipts.length} payment(s) were posted to an older statement that a newer one absorbed`,
            explanation: `${money(total)} was recorded against a statement whose balance had already rolled into a newer statement, so billing never sees it and the client may appear to owe it again (legacy data).`,
            refs: receipts.map(p => ({ kind: 'payment', id: p.payment_id })), fix: FIX.repairScript() }));
      }
      if (reversals.length) {
         const total = sum(reversals, p => num(p.payment_amount));
         out.push(build({ code: 'mistagged_payment', severity: 'money', scope, amount: total, stage: 'issued',
            title: `${reversals.length} payment reversal(s) were posted to an older statement that a newer one absorbed`,
            explanation: `${money(total)} of payments was reversed against a statement whose balance had already rolled into a newer statement, so billing never saw the reversal and the client may owe ${money(total)} more than any screen shows (legacy data). The repair script does not apply reversals.`,
            refs: reversals.map(p => ({ kind: 'payment', id: p.payment_id })), fix: FIX.accountant(scope, 'Review the reversal and correct the balance') }));
      }
   }
   return out;
}

/**
 * Statement arithmetic.
 *
 * A statement issued by the current code has a frozen issue (invoice_issues.payload, see
 * explain-queries FROZEN): its charges must equal its billable lines plus the job write-offs
 * the writer FOLDED into them (hidden mode). Write-offs the statement SHOWS separately are not
 * part of the charges. A replacement invoice (void and rebill) has correction lines instead of
 * stamped transactions: its frozen lines are the lines. Any mismatch is a defect
 * (statement_lines_mismatch, also the domino guard's invariant 4).
 *
 * The activation boundary decides which statements the current code must have issued. A statement
 * created at or after it (after_activation === true) with NO frozen issue is itself a defect: the
 * evidence is missing, so it is a 'mismatch' (reason 'missing_issue') whatever its arithmetic. A
 * cutover source root is the exception: its frozen issue is set aside on purpose because its
 * balance was split into per-business slices.
 *
 * A historical statement (before the boundary) has no frozen record. Its gap is explained only
 * when the saved lines and the bounds of the old behaviour support it: the old finalize floored
 * each saved line to whole dollars, so every saved line is a whole-dollar amount and each one lost
 * at most $0.99 (truncation needs that per-line evidence, not only a small gap); and job credits
 * entered since the previous statement may have been folded in (so a shortfall is at most those
 * write-offs). Anything else is left for review (statement_gap_unexplained).
 *
 * after_activation is tri-state: true (issued at or after the boundary), false (before), or null: the boundary is
 * known but the statement's own time is not (no created_at, no frozen issue time, no audited insert; see
 * explain-queries.loadStatements). An undated statement is reviewed like history and never a 'mismatch' on that
 * basis alone. A row without the field (no boundary recorded) counts as issued after it.
 *
 * Folded-credit evidence is only what the writer could fold: write-offs with no customer_invoice_id (pricing
 * excludes invoice-linked ones from job charges, invoiceCalculations/transactionCalculations) with a known creation
 * time strictly after the previous statement's and at or before this one's.
 *
 * A gap carries both comparisons for a statement with a frozen issue: `failed` names which one disagreed
 * ('charges' = charges vs lines plus folded write-offs; 'frozen' = stamped lines vs the frozen issue lines),
 * with `charges`, `frozenTotal` and `stampedTotal` so the explanation can name the figures.
 */
function statementGaps({ statements = [], lines = [], writeoffs = [] }) {
   const needsLines = statements.some(s => s.stamped_lines_total == null || s.stamped_line_count == null || s.stamped_fractional_count == null);
   const byInvoice = needsLines ? billableByInvoice(lines) : new Map();
   const wByScope = groupBy(writeoffs, scopeOf);
   const out = [];
   for (const rows of groupBy(statements.filter(isStatement), scopeOf).values()) {
      const ordered = rows.slice().sort((a, b) => (day(a.invoice_date) || '').localeCompare(day(b.invoice_date) || '') ||
         (createdKey(a) || '').localeCompare(createdKey(b) || '') || a.customer_invoice_id - b.customer_invoice_id);
      const ws = byCreation((wByScope.get(scopeOf(rows[0])) || []).filter(w => w.customer_invoice_id == null));
      const creditThrough = [0];
      for (const w of ws) creditThrough.push(creditThrough.at(-1) + Math.abs(cents(w.row.writeoff_amount)));
      ordered.forEach((s, i) => {
         const own = byInvoice.get(Number(s.customer_invoice_id)) || [];
         const lineCount = s.stamped_line_count != null ? Number(s.stamped_line_count) : own.length;
         const stamped = stampedTotal(s, own);
         // Every comparison below is in integer cents: a one-cent difference is a difference.
         const charges = cents(s.total_charges);
         const undated = s.after_activation === null;
         if (s.has_issue) {
            const replacement = s.is_replacement === true;
            const frozen = s.frozen_lines_total != null ? cents(s.frozen_lines_total) : cents(stamped);
            const lineTotal = replacement ? frozen : cents(stamped);
            const expected = lineTotal + cents(s.folded_writeoffs);
            const gap = charges - expected;
            const frozenGap = replacement ? 0 : cents(stamped) - frozen;
            // A priced issue payload already existed before the guard did. Only a statement issued at or
            // after the invariant's activation boundary (after_activation, see explain-queries) is a
            // 'mismatch' that may open a flag; an older or undated one stays visible as an unexplained gap to review.
            const kind = s.after_activation === false || undated ? 'unexplained' : 'mismatch';
            const failed = [...(gap !== 0 ? ['charges'] : []), ...(frozenGap !== 0 ? ['frozen'] : [])];
            if (failed.length) out.push({ statement: s, kind, lineCount, lineTotal: dollars(lineTotal), expected: dollars(expected), gap: dollars(gap !== 0 ? gap : frozenGap),
               failed, charges: dollars(charges), frozenTotal: dollars(frozen), stampedTotal: dollars(cents(stamped)), folded: dollars(cents(s.folded_writeoffs)),
               ...(undated ? { undated: true } : {}) });
            return;
         }
         const gap = charges - cents(stamped);
         if (s.after_activation === true && s.cutover_source !== true) {
            out.push({ statement: s, kind: 'mismatch', reason: 'missing_issue', lineCount, lineTotal: stamped, expected: stamped, gap: dollars(gap) });
            return;
         }
         if (gap === 0) return;
         const from = ordered[i - 1];
         // Job credits entered strictly after the previous statement and no later than this one: the only write-offs
         // the old writer could have folded into these charges. Every timestamp involved must be known; an undated
         // write-off (or statement) is no evidence.
         const sKey = createdKey(s), fromKey = from ? createdKey(from) : null;
         const credits = sKey && (!from || fromKey)
            ? creditThrough[boundary(ws, sKey, true)] - creditThrough[from ? boundary(ws, fromKey, true) : 0] : 0;
         // Saved lines that are not whole dollars cannot have been floored. Counted by the loader
         // (stamped_fractional_count) or from the given lines when they are all here; unknown is not evidence.
         const fractional = s.stamped_fractional_count != null ? Number(s.stamped_fractional_count)
            : own.length === lineCount ? own.filter(l => cents(l.total_transaction) % 100 !== 0).length : null;
         // Each floored line lost at most 99 cents.
         const truncation = gap > 0 && lineCount > 0 && fractional === 0 && gap <= lineCount * 99;
         // A shortfall is a folded credit only when eligible write-offs exist and cover it exactly or more.
         const folded = gap < 0 && credits > 0 && -gap <= credits;
         out.push({ statement: s, kind: truncation ? 'truncation' : folded ? 'folded' : 'unexplained', lineCount, lineTotal: stamped, expected: stamped, gap: dollars(gap),
            ...(undated ? { undated: true } : {}) });
      });
   }
   return out;
}

function detectTruncatedLegacyLines(input, gaps = statementGaps(input)) {
   return gaps.filter(g => g.kind === 'truncation').map(g => {
      const scope = scopeParts(g.statement);
      return build({ code: 'truncated_legacy_lines', severity: 'record', scope, amount: Math.abs(g.gap), stage: 'issued',
         title: `${g.statement.invoice_number || 'A statement'}: its lines do not add up to its charges`,
         explanation: `Charges are ${money(g.statement.total_charges)} but the saved lines total ${money(g.expected)}. The old finalize rounded each saved line down to whole dollars (${g.lineCount} whole-dollar line(s), so up to ${money(g.lineCount * 0.99)}); the client was charged the correct amount.`,
         refs: [{ kind: 'invoice', id: g.statement.customer_invoice_id }], fix: FIX.noneNeeded() });
   });
}

// Which figures of a statement with a frozen issue disagreed, in plain words (statementGaps `failed`).
function issuedComparison(g) {
   const failed = list(g.failed);
   const parts = [];
   if (failed.includes('frozen')) parts.push(`When it was issued it froze ${money(g.frozenTotal)} of lines, but the lines stamped on it now total ${money(g.stampedTotal)}, so lines were added, changed or removed after issue.`);
   if (failed.includes('charges')) parts.push(`Charges are ${money(g.charges)} but its lines (${money(g.lineTotal)})${cents(g.folded) ? ` and folded write-offs (${money(g.folded)})` : ''} total ${money(g.expected)}.`);
   if (failed.length === 1 && failed[0] === 'frozen') {
      // The charges agree with the stamped lines, through the write-off folded into them when there is one.
      const folded = cents(g.folded);
      parts.push(folded
         ? `The charges reconcile to the stamped lines through the folded write-off: ${money(g.charges)} charges = ${money(g.stampedTotal)} stamped ${folded < 0 ? '−' : '+'} ${money(Math.abs(g.folded))} folded ${folded < 0 ? 'credit' : 'charge'}.`
         : `Charges of ${money(g.charges)} match the stamped lines.`);
   }
   return parts.join(' ');
}

// The title of a gap, naming the comparison that failed: the stamped lines vs the frozen issue, or the charges vs the lines.
function gapTitle(g) {
   const failed = list(g.failed), number = g.statement.invoice_number || 'A statement';
   if (failed.length === 1 && failed[0] === 'frozen') return `${number}: its stamped lines differ from what was issued by ${money(Math.abs(g.gap))}`;
   if (failed.includes('charges')) return `${number}: charges and ${cents(g.folded) ? 'lines plus folded write-offs' : 'lines'} differ by ${money(Math.abs(g.gap))}`;
   return `${number}: charges and saved lines differ by ${money(Math.abs(g.gap))}`;
}

function detectStatementLinesMismatch(input, gaps = statementGaps(input)) {
   return gaps.filter(g => g.kind === 'mismatch').map(g => {
      const scope = scopeParts(g.statement);
      if (g.reason === 'missing_issue') return build({ code: 'statement_lines_mismatch', severity: 'money', scope, amount: Math.abs(g.gap), stage: 'issued',
         title: `${g.statement.invoice_number || 'A statement'}: issued without a record of what was billed`,
         explanation: `This statement was issued after the integrity check was switched on, but there is no frozen record of its lines, so its charges of ${money(g.statement.total_charges)} cannot be checked (saved lines total ${money(g.expected)}).`,
         refs: [{ kind: 'invoice', id: g.statement.customer_invoice_id }], fix: FIX.accountant(scope, 'Review this statement and correct it with a credit memo or rebill') });
      const frozenOnly = list(g.failed).length === 1 && g.failed[0] === 'frozen';
      return build({ code: 'statement_lines_mismatch', severity: 'money', scope, amount: Math.abs(g.gap), stage: 'issued',
         title: `${g.statement.invoice_number || 'A statement'}: ${frozenOnly ? 'its lines no longer match what was issued' : 'lines plus write-offs do not equal its charges'}`,
         explanation: `${issuedComparison(g)} A statement issued by the current billing code must balance exactly.`,
         refs: [{ kind: 'invoice', id: g.statement.customer_invoice_id }], fix: FIX.accountant(scope, 'Review this statement and correct it with a credit memo or rebill') });
   });
}

/** A historical gap the old rounding and credit folding cannot explain: left for review, not guessed at. */
function detectUnexplainedStatementGaps(input, gaps = statementGaps(input)) {
   return gaps.filter(g => g.kind === 'unexplained').map(g => {
      const scope = scopeParts(g.statement);
      const when = g.undated ? ' Its creation time is not recorded, so it is reviewed as history and does not block billing.' : '';
      return build({ code: 'statement_gap_unexplained', severity: 'record', scope, amount: Math.abs(g.gap), stage: 'issued',
         title: gapTitle(g),
         explanation: list(g.failed).length
            ? `${issuedComparison(g)} ${g.undated ? 'It' : 'It was issued before the integrity check was switched on, so it'} needs a person to look at it.${when}`
            : `Charges are ${money(g.statement.total_charges)} but the saved lines total ${money(g.expected)} (${g.lineCount} line(s)). The old whole-dollar rounding and folded credits cannot account for the difference, so it needs a person to look at it.${when}`,
         refs: [{ kind: 'invoice', id: g.statement.customer_invoice_id }], fix: FIX.accountant(scope, 'Review how this statement was built') });
   });
}

// ── existing audit discrepancy kinds in plain English ───────────────────────
const AUDIT_KINDS = {
   duplicate_same_day_parent_invoices: { severity: 'money', title: 'Two statements were issued on the same day',
      explain: d => `${d.detail} Both are being counted as owed.`, fix: FIX.dedupe },
   stale_rolled_forward_balance: { severity: 'record', title: 'An older statement still shows a balance that was rolled forward',
      explain: d => `${d.invoice_number || 'An older statement'} still shows a balance, but a newer statement already carries it. The client does not owe it twice; the old row only needs tidying.`, fix: FIX.audit },
   writeoff_on_paid_invoice: { severity: 'info', title: 'A write-off is attached to a statement that is already paid',
      explain: d => `${d.detail}`, fix: FIX.audit },
   invoice_remaining_drift: { severity: 'money', title: 'A statement\'s balance does not match its payments and write-offs',
      explain: d => `${d.detail}`, fix: FIX.audit },
   stale_parent_remaining: { severity: 'record', title: 'A statement row shows an old balance',
      explain: d => `${d.detail}`, fix: FIX.audit },
   paid_flag_mismatch_open: { severity: 'money', title: 'A statement is marked paid but still has a balance',
      explain: d => `${d.detail}`, fix: FIX.audit },
   paid_flag_mismatch_closed: { severity: 'record', title: 'A statement has no balance but is not marked paid',
      explain: d => `${d.detail}`, fix: FIX.audit },
   writeoff_exceeds_invoice: { severity: 'money', title: 'Write-offs are larger than the statement',
      explain: d => `${d.detail}`, fix: s => FIX.accountant(s, 'Review these write-offs') },
   unlinked_payments: { severity: 'money', title: 'Payments are not applied to any statement',
      explain: d => `${d.detail}`, fix: FIX.unlinkedPayments },
   unbilled_pre_bill_transactions: { severity: 'money', title: 'Work dated before the last statement was never billed',
      explain: d => `${d.detail}`, fix: FIX.lateWork }
};

/**
 * The money an audit discrepancy is about. Most kinds carry diff_amount; unlinked_payments and
 * unbilled_pre_bill_transactions only list the ledger rows they refer to, so the amount is the sum of
 * those rows (`rows` = { payments, transactions } of the same client and business).
 */
function auditAmount(d, rows = {}) {
   if (d.diff_amount != null && Number.isFinite(Number(d.diff_amount))) return abs(d.diff_amount);
   const wantedPayments = new Set(list(d.payment_ids).map(Number)), wantedLines = new Set(list(d.transaction_ids).map(Number));
   if (wantedPayments.size) return Math.abs(sum(list(rows.payments).filter(p => wantedPayments.has(Number(p.payment_id))), p => -num(p.payment_amount)));
   if (wantedLines.size) return Math.abs(sum(list(rows.transactions).filter(t => wantedLines.has(Number(t.transaction_id))), t => num(t.total_transaction)));
   return 0;
}

// Statement-math findings that, on an older statement, are rolled-forward history.
const ROLLED_FORWARD_KINDS = new Set(['invoice_remaining_drift', 'paid_flag_mismatch_open']);

/** The statement ids on the newest statement date: the chain that holds the client's debt. */
function newestStatementIds(invoices) {
   const parents = list(invoices).filter(i => !i.parent_invoice_id || Number(i.parent_invoice_id) === Number(i.customer_invoice_id));
   const newestDate = parents.map(p => day(p.invoice_date)).filter(Boolean).sort().pop();
   return parents.filter(p => day(p.invoice_date) === newestDate).map(p => Number(p.customer_invoice_id));
}

/** Map the audit engine's discrepancies (one client, one business) to explainer issues. */
function mapAuditDiscrepancies(discrepancies, scope, rows = {}) {
   const newest = rows.newestStatementIds ? new Set(list(rows.newestStatementIds).map(Number)) : null;
   return list(discrepancies).map(d => {
      const meta = AUDIT_KINDS[d.kind];
      const refs = [...(d.parent_invoice_id ? [{ kind: 'invoice', id: d.parent_invoice_id }] : []),
         ...list(d.payment_ids).map(id => ({ kind: 'payment', id })), ...list(d.transaction_ids).map(id => ({ kind: 'transaction', id })),
         ...(d.writeoff_id ? [{ kind: 'writeoff', id: d.writeoff_id }] : [])];
      // The audit grades its own findings: one it calls 'info' (under $1, or a drift fully
      // covered by unbilled write-off credit) is not a money problem here either.
      let severity = !meta ? 'info' : meta.severity === 'money' && d.severity === 'info' ? 'info' : meta.severity;
      // Rolling-balance model: the client's debt is the NEWEST statement chain. A balance
      // mismatch on an older statement that a newer one carried forward is history, not money.
      const olderStatement = newest && d.parent_invoice_id != null && !newest.has(Number(d.parent_invoice_id))
         && ROLLED_FORWARD_KINDS.has(d.kind);
      if (olderStatement && severity === 'money') severity = 'record';
      // A drift partly covered by write-off credit: the uncovered part is what is in question.
      const amount = d.uncovered_amount != null && Number.isFinite(Number(d.uncovered_amount)) && severity !== 'info'
         ? abs(d.uncovered_amount) : auditAmount(d, rows);
      return build({ code: d.kind, severity, scope, amount,
         title: meta ? meta.title : String(d.kind).replace(/_/g, ' '),
         explanation: (meta ? meta.explain(d) : String(d.detail || '')) + (olderStatement
            ? ' This is an older statement: a newer statement already carries the client\'s balance, so what the client owes now is not affected.' : ''),
         refs, fix: meta ? meta.fix(scope) : FIX.audit(scope) });
   });
}

// ── open domino-guard flags ─────────────────────────────────────────────────
/**
 * Lines whose tracker origin is proven (tracker_link_entry_ids, see explain-queries.loadLines) but which no
 * longer name that tracker entry, created at or after the invariant's boundary (after_branch). The domino
 * guard's invariant 3 (integrity-checks trackerSourceFailure) and Explain's repair targets use this one test.
 */
function trackerSourceLost(lines) {
   return list(lines).filter(l => {
      const linked = list(l.tracker_link_entry_ids).map(Number).filter(Number.isInteger);
      return l.after_branch && linked.length && (l.source_timesheet_entry_id == null || !linked.includes(Number(l.source_timesheet_entry_id)));
   });
}

/**
 * What each event/row-based guard invariant finds in THIS snapshot, in the shape of the flag detail the check
 * writes. A flag stays open (one per code) while its failing rows change, and its stored detail is what the check
 * saw when it OPENED it, so it can name rows already repaired and miss rows that fail now. Explain points the
 * user at these current rows and keeps the stored detail as history. three_view_drift needs the engine and AR
 * views and is not recomputed here: its stored detail stands.
 */
function currentFlagEvidence({ lines = [], statements = [], writeoffs = [] }, gaps = statementGaps({ statements, lines, writeoffs })) {
   const wrong = list(lines).filter(l => !isBilled(l) && wrongBusinessLine(l));
   const wrongLines = [...groupBy(wrong, scopeOf).values()].flat();
   const lost = trackerSourceLost(lines);
   const bad = gaps.filter(g => g.kind === 'mismatch');
   return {
      unbilled_wrong_business_job: { transactionIds: wrongLines.map(l => l.transaction_id), count: wrongLines.length, amount: sum(wrongLines, l => num(l.total_transaction)) },
      tracker_source_lost: { transactionIds: lost.map(l => l.transaction_id), count: lost.length },
      // Each statement keeps the comparison that failed, so the blocking card words it as the statement's own card does.
      statement_lines_mismatch: { statements: bad.map(g => ({ invoiceId: g.statement.customer_invoice_id, number: g.statement.invoice_number, gap: g.gap,
         ...(g.reason ? { reason: g.reason } : { failed: list(g.failed) }),
         comparison: g.reason === 'missing_issue'
            ? `There is no frozen record of its lines, so its charges of ${money(g.statement.total_charges)} cannot be checked.`
            : issuedComparison(g) })), count: bad.length }
   };
}

// The comparison a stored statement_lines_mismatch detail says failed when the flag was opened (integrity-checks).
function storedComparison(x) {
   if (x.reason === 'missing_issue') return 'It had no frozen record of its lines, so its charges could not be checked.';
   const failed = list(x.failed);
   const parts = [...(failed.includes('frozen') ? ['its stamped lines differed from the lines frozen when it was issued'] : []),
      ...(failed.includes('charges') ? ['its charges differed from its lines plus folded write-offs'] : [])];
   if (!parts.length) return 'It failed the statement check (which comparison failed was not recorded).';
   const text = parts.join(', and ');
   return `${text.charAt(0).toUpperCase()}${text.slice(1)}.`;
}

const FLAG_KINDS = {
   three_view_drift: { title: 'Create invoices, Account audit and AR show different balances',
      explain: d => `The check found the three screens disagree${d.diffs ? ` (${Object.entries(d.diffs).filter(([, v]) => Math.abs(num(v)) >= 0.01).map(([k, v]) => `${k.replace(/_/g, ' ')} ${money(v)}`).join('; ')})` : ''}.`,
      amount: d => Math.max(0, ...Object.values(d.diffs || {}).map(abs)), fix: (s) => FIX.audit(s) },
   unbilled_wrong_business_job: { title: 'Unbilled work sits on a job that belongs to another business',
      explain: d => `${d.count || list(d.transactionIds).length} unbilled line(s) are on a job this business may not bill.`, amount: d => abs(d.amount),
      fix: (s, ids) => FIX.moveJob(s, ids) },
   tracker_source_lost: { title: 'Tracker work lost the link to the tracker entry it came from',
      explain: d => `${d.count || list(d.transactionIds).length} line(s) created from the time tracker no longer name their tracker entry, so the work cannot be traced back to the time that was logged.`,
      amount: () => 0, fix: (s, ids, flagId, requester) => FIX.reviewTrackerSource(s, ids, flagId, requester) },
   statement_lines_mismatch: { title: 'A statement issued after the check was switched on failed the statement check',
      // Current evidence words each statement's failed comparison with its figures; a stored detail (history) names
      // the comparison only (`failed` / `reason`), and a flag saved before it recorded either is described neutrally.
      explain: d => list(d.statements).length
         ? list(d.statements).map(x => `${x.number || 'A statement'}: ${x.comparison || storedComparison(x)}`).join(' ')
         : `${d.count || 0} statement(s) failed the statement check.`,
      amount: d => sum(list(d.statements), x => abs(x.gap)), fix: s => FIX.accountant(s, 'Review these statements and correct them with a credit memo or rebill') }
};
const flagDetail = d => { if (typeof d !== 'string') return d || {}; try { return JSON.parse(d) || {}; } catch (_) { return {}; } };

const flagRowRefs = d => [...list(d.transactionIds).map(id => ({ kind: 'transaction', id })), ...list(d.statements).map(x => ({ kind: 'invoice', id: x.invoiceId }))];

/**
 * Open domino-guard flags (client_integrity_flags) for ONE client and business as Explain issues: each one
 * blocks finalize, CSV and draft send until fixed or acknowledged, so Explain must show it with its rows.
 *
 * `current` (currentFlagEvidence of the same snapshot) supplies the repair targets: the rows that fail the
 * invariant NOW. The rows the check found when it opened the flag stay on `flag.detectedRefs` as history.
 * When nothing fails any more, the card says so (the next check clears the flag) instead of pointing at
 * repaired rows. Without `current` for a code (three_view_drift, or no snapshot) the stored detail is used.
 * `requester` ({ accountId, userId }) fills in the ids of an advertised API route (FIX.reviewTrackerSource).
 */
function mapOpenFlags(openFlags, scope, current = null, requester = null) {
   return list(openFlags).filter(f => !f.resolved_at).map(f => {
      const detected = flagDetail(f.detail), meta = FLAG_KINDS[f.code];
      const now = current && current[f.code] ? current[f.code] : null;
      const detail = now || detected;
      const repaired = !!now && !flagRowRefs(now).length;
      const transactionIds = list(detail.transactionIds);
      const label = meta ? meta.title.charAt(0).toLowerCase() + meta.title.slice(1) : String(f.code).replace(/_/g, ' ');
      const blocked = 'Finalize, CSV and sending a draft are refused until this is fixed (the check clears itself on the next run) or an admin acknowledges it with a reason.';
      return { ...build({ code: 'integrity_flag', severity: 'money', scope, amount: repaired || !meta ? 0 : meta.amount(detail),
         title: `Billing is blocked: ${label}`,
         explanation: repaired
            ? `When this flag was opened: ${meta.explain(detected)} Those rows no longer fail the check. ${blocked}`
            : `${meta ? meta.explain(detail) : 'The integrity check failed.'} ${blocked}`,
         refs: [{ kind: 'integrity_flag', id: f.flag_id }, ...flagRowRefs(detail)],
         fix: repaired ? FIX.awaitCheck() : meta ? meta.fix(scope, transactionIds.slice(0, MAX_REFS), f.flag_id, requester) : FIX.integrity(scope) }),
         flag: { flagId: f.flag_id, code: f.code, detectedAt: f.detected_at || null, detectedRefs: flagRowRefs(detected).slice(0, MAX_REFS) } };
   });
}

// ── timeline ────────────────────────────────────────────────────────────────
/**
 * One entry per issued statement, oldest first, plus the "now" entry.
 * `audit` is auditCustomerLedger() output for ONE business; the rest are that
 * business' raw rows. Balance figures come from the audit engine so the last
 * statement and the "now" entry agree with Account audit.
 *
 * Every amount is listed once:
 *   held credit   finalize posts each held-receipt application as a linked compatibility payment
 *                 (payments/receipt-ledger consumeCredit). `creditApplications` (ar_applications with
 *                 a credit and a compatibility_payment_id) turns that payment into the credit line; the
 *                 frozen heldCreditApplied only adds the part no linked payment on the statement covers.
 *   write-offs    those linked to the chain, plus, for a statement issued by the current code, the
 *                 write-offs its frozen issue counted in total_write_offs: job write-offs shown
 *                 separately (no customer_invoice_id) by id, and any remainder as one line.
 *   corrections   every correction posting carried by the statement, both signs (a credit-memo
 *                 reversal adds back what the memo took off).
 */
function* timelineSteps({ audit, invoices, payments, writeoffs, lines, corrections = [], entity = null, statements = [], creditApplications = [] }) {
   const parents = invoices.filter(isStatement).slice().sort((a, b) => (day(a.invoice_date) || '').localeCompare(day(b.invoice_date) || '') ||
      a.customer_invoice_id - b.customer_invoice_id);
   const breakdown = new Map(audit.invoice_breakdown.map(r => [Number(r.root_id), r]));
   // The loaded statements (explain-queries.loadStatements) carry what the issue froze for a statement the
   // current code issued: its priced lines, the job write-offs folded into its charges, the held credit
   // applied. A statement without a frozen issue (historical) falls back to its stamped lines.
   const frozenBy = new Map(statements.filter(s => s.has_issue).map(s => [Number(s.customer_invoice_id), s]));
   const rootByInvoice = new Map(invoices.map(i => [Number(i.customer_invoice_id), Number(i.parent_invoice_id || i.customer_invoice_id)]));
   const chainOf = x => rootByInvoice.get(Number(x.customer_invoice_id));
   const paymentsBy = groupBy(payments, chainOf), writeoffsBy = groupBy(writeoffs, chainOf);
   const correctionsBy = groupBy(corrections.filter(c => num(c.amount) !== 0), c => Number(c.invoice_id));
   const linesBy = groupBy(lines.filter(l => isBilled(l)), l => Number(l.customer_invoice_id));
   const creditPayments = new Map(list(creditApplications).filter(a => a.credit_id != null && a.compatibility_payment_id != null)
      .map(a => [Number(a.compatibility_payment_id), a]));
   const entries = yield* mapRows(parents, (p, i) => {
      const root = Number(p.customer_invoice_id);
      const own = (linesBy.get(Number(p.customer_invoice_id)) || []).filter(isBillable);
      const prevEnd = i > 0 ? day(parents[i - 1].end_date) : null;
      const frozen = frozenBy.get(Number(p.customer_invoice_id)) || null;
      // A replacement (void and rebill) has correction lines instead of stamped work: nothing is late.
      const late = prevEnd && !(frozen && frozen.is_replacement) ? own.filter(l => day(l.transaction_date) <= prevEnd) : [];
      const row = breakdown.get(Number(p.customer_invoice_id));
      const folded = frozen ? num(frozen.folded_writeoffs) : 0;
      const issuedCredit = frozen ? num(frozen.frozen_credit_applied) : 0;
      const newCharges = frozen
         ? { lines: Number(frozen.frozen_line_count ?? own.length), hours: round2(frozen.frozen_hours ?? sum(own.filter(l => String(l.transaction_type || '').toLowerCase() === 'time'), l => num(l.quantity))),
            amount: round2(num(frozen.frozen_lines_total) + Math.max(0, folded)), late: { lines: late.length, amount: sum(late, l => num(l.total_transaction)) } }
         : { lines: own.length, hours: sum(own.filter(l => String(l.transaction_type || '').toLowerCase() === 'time'), l => num(l.quantity)),
            amount: sum(own, l => num(l.total_transaction)), late: { lines: late.length, amount: sum(late, l => num(l.total_transaction)) } };
      const shownWriteOffs = (writeoffsBy.get(root) || []).map(x => ({ id: x.writeoff_id, date: day(x.writeoff_date), amount: round2(abs(x.writeoff_amount)) }));
      // What the frozen issue counted in total_write_offs: job write-offs shown separately carry no
      // customer_invoice_id, so no chain names them; the remainder (credits from absorbed chains) is one line.
      const issuedWriteOffs = [];
      if (frozen) {
         const shownIds = new Set(shownWriteOffs.map(w => Number(w.id)));
         for (const w of list(frozen.frozen_job_writeoffs)) {
            if (shownIds.has(Number(w.writeoff_id))) continue;
            issuedWriteOffs.push({ id: w.writeoff_id, date: day(w.writeoff_date), amount: round2(-num(w.writeoff_amount)) });
         }
         const rest = round2(-num(frozen.frozen_writeoff_total) - sum(issuedWriteOffs, w => w.amount));
         if (cents(rest) !== 0) issuedWriteOffs.push({ id: null, kind: 'counted_at_issue', date: day(p.invoice_date), amount: rest });
      }
      // A job write-off folded into the charges is a credit of that statement even though no write-off row names it.
      const writeOffs = [...shownWriteOffs, ...issuedWriteOffs,
         ...(folded < 0 ? [{ id: null, kind: 'folded_into_charges', date: day(p.invoice_date), amount: round2(-folded) }] : [])];
      const chainPayments = paymentsBy.get(root) || [];
      const linkedCredit = chainPayments.filter(x => creditPayments.has(Number(x.payment_id)));
      // The part of the frozen held credit that finalize posted as linked payments on the statement row itself.
      const postedAtIssue = sum(linkedCredit.filter(x => Number(x.customer_invoice_id) === Number(p.customer_invoice_id) && num(x.payment_amount) < 0), x => -num(x.payment_amount));
      const unposted = round2(issuedCredit - postedAtIssue);
      const credits = [...(correctionsBy.get(root) || [])
         .map(c => ({ id: c.posting_id ?? c.link_id ?? c.refund_id, ...(c.kind ? { kind: c.kind } : {}), amount: round2(-num(c.amount)) })),
         ...linkedCredit.map(x => ({ id: creditPayments.get(Number(x.payment_id)).application_id ?? null, kind: 'held_credit_applied', paymentId: x.payment_id,
            amount: round2(-num(x.payment_amount)) })),
         ...(cents(unposted) > 0 ? [{ id: null, kind: 'held_credit_applied', amount: unposted }] : [])];
      const paid = chainPayments.filter(x => !creditPayments.has(Number(x.payment_id))).map(x => ({
         ...(x.receipt_id ? { receiptId: x.receipt_id } : { paymentId: x.payment_id }), date: day(x.payment_date), amount: round2(-num(x.payment_amount)) }));
      const balanceAfter = row ? round2(row.expected_remaining) : round2(p.remaining_balance_on_invoice);
      const carriedIn = round2(p.beginning_balance);
      // carried in + new charges - payments - write-offs - credits = the balance after, to the cent, when the statement is fully explained.
      const centsOf = parts => parts.reduce((n, x) => n + cents(x.amount), 0);
      const reconciles = cents(carriedIn) + cents(newCharges.amount) - centsOf(paid) - centsOf(writeOffs) - centsOf(credits) === cents(balanceAfter);
      return {
         invoiceId: p.customer_invoice_id, number: p.invoice_number || null, date: day(p.invoice_date), workThrough: day(p.end_date),
         ...(entity ? { entityId: entity.billing_entity_id, entityName: entity.name } : {}),
         carriedIn, newCharges, payments: paid, writeOffs, credits, balanceAfter, reconciles,
         source: frozen ? (frozen.is_replacement ? 'replacement' : 'issue') : 'stamped_lines'
      };
   });
   // The balance side prices only what the next statement would include (in_period, set by the loader
   // for today's period); the diagnostic detectors see every unbilled line.
   const unbilled = lines.filter(l => !isBilled(l) && isBillable(l) && l.in_period !== false);
   return { entries, unbilled: { lines: unbilled.length, hours: sum(unbilled.filter(l => String(l.transaction_type || '').toLowerCase() === 'time'), l => num(l.quantity)),
      amount: sum(unbilled, l => num(l.total_transaction)) } };
}

/**
 * The final "now" entry: unbilled work, held credit and the one balance every screen shows.
 *   balance          what Create invoices shows: the engine's total AFTER held credit is applied
 *                    (the audit's own figure only when the engine could not be read);
 *   preCreditBalance the engine's total before held credit; auditBalance is Account audit's pre-credit figure;
 *   billedAr         the AR projection's outstanding for the same client and business(es);
 * Each comparison keeps its own field so a credit never looks like drift.
 */
function buildNowEntry({ unbilled, heldCredit = 0, balance, preCreditBalance = null, auditBalance = null, billedAr = null,
   engineOutstanding = null, auditOutstanding = null, balanceSource = 'engine' }) {
   const known = v => v != null && Number.isFinite(Number(v));
   const same = (a, b) => cents(a) === cents(b);
   return { kind: 'now', unbilled, heldCredit: round2(heldCredit), balance: round2(balance), balanceSource,
      ...(known(preCreditBalance) ? { preCreditBalance: round2(preCreditBalance) } : {}),
      ...(known(auditBalance) ? { auditBalance: round2(auditBalance) } : {}),
      ...(known(billedAr) ? { billedAr: round2(billedAr) } : {}),
      ...(known(preCreditBalance) && known(auditBalance) ? { agrees: same(preCreditBalance, auditBalance) } : {}),
      ...(known(billedAr) && known(engineOutstanding) ? { arAgrees: same(billedAr, engineOutstanding) } : {}),
      ...(known(auditOutstanding) && known(engineOutstanding) ? { outstandingAgrees: same(auditOutstanding, engineOutstanding) } : {}) };
}

// ── pre-bill checks ─────────────────────────────────────────────────────────
const LINE_CODES = 4; // unbilled_not_billable_type, wrong_business_job, wrong_year_job, late_work
/**
 * checks per grid row: { count, codes } from the issues that affect the NEXT statement.
 * `rows` are the AccountsWithBalance rows; `lines`/`statements`/`writeoffs` are the two
 * set-based loads for all listed clients (explain-queries.loadPreBillRows).
 */
function* preBillSteps({ rows, lines, statements = [], writeoffs = [], legacyGate = false }) {
   const throughByScope = new Map(rows.map(r => [`${r.customer_id}:${r.billing_entity_id ?? ''}`, r.lastWorkThrough]));
   const drafts = rows.filter(r => r.openDraftId != null).map(r => ({ draft_id: r.openDraftId, customer_id: r.customer_id, billing_entity_id: r.billing_entity_id }));
   // Codes found per scope, keyed like an issue (`${customerId}:${entityId}`, customerId a number: scopeParts).
   const found = new Map();
   const has = (key, code) => { const s = found.get(key); return s !== undefined && s.has(code); };
   const mark = (key, code) => { let s = found.get(key); if (s === undefined) found.set(key, s = new Set()); s.add(code); };
   // The line detectors only change what the next statement says through their UNBILLED issues: one per scope with
   // at least one matching line, all affectsNextStatement. So a scope has the code exactly when one of its lines
   // passes the detector's own test (and is unbilled); the issues' wording and refs are not needed for the chip.
   // detectUnbilledNotBillableType, detectWrongBusinessJob (unbilled stage), detectWrongYearJob (unbilled stage),
   // detectLateWork (with the grid row's work-through date). A scope stops testing a code once it has it.
   for (let i = 0; i < lines.length; i++) {
      if (i % 128 === 127) yield;
      const l = lines[i];
      const key = `${Number(l.customer_id)}:${l.entity_id ?? l.billing_entity_id ?? ''}`;
      // Only these four codes are marked inside this loop, so a scope holding four has every one: no test below could
      // mark anything more for it (each is guarded by !has), and the line is skipped without running any of them.
      const have = found.get(key);
      if (have !== undefined && have.size === LINE_CODES) continue;
      if (!has(key, 'unbilled_not_billable_type') && unbilledNotBillableLine(l)) mark(key, 'unbilled_not_billable_type');
      if (!has(key, 'wrong_business_job') && !isBilled(l) && wrongBusinessLine(l)) mark(key, 'wrong_business_job');
      if (!has(key, 'wrong_year_job') && !isBilled(l) && wrongYearLine(l)) mark(key, 'wrong_year_job');
      if (!has(key, 'late_work') && lateAgainst(l, l.last_through ?? throughByScope.get(scopeOf(l)) ?? null)) mark(key, 'late_work');
   }
   for (const i of [...detectOpenDrafts(drafts), ...detectBilldayWriteoffDoubleCredit({ statements, writeoffs, legacyGate })]) {
      if (i.affectsNextStatement && PRE_BILL_CODES.includes(i.code)) mark(`${i.customerId}:${i.entityId ?? ''}`, i.code);
   }
   return new Map(rows.map(r => {
      const key = `${r.customer_id}:${r.billing_entity_id ?? ''}`;
      const codes = PRE_BILL_CODES.filter(c => has(key, c));
      return [key, { count: codes.length, codes }];
   }));
}

const lineDetectors = [billedNotBillableTypeSteps, unbilledNotBillableTypeSteps, wrongBusinessJobSteps, wrongYearJobSteps, lateWorkSteps];

module.exports = {
   PRE_BILL_CODES, FIX, round2, scopeOf, day, createdKey, nextStatementOf, newestStatementIds,
   lineDetectors,
   detectBilledNotBillableType: lines => finish(billedNotBillableTypeSteps(lines)),
   detectUnbilledNotBillableType: lines => finish(unbilledNotBillableTypeSteps(lines)),
   detectWrongBusinessJob: lines => finish(wrongBusinessJobSteps(lines)),
   detectWrongYearJob: lines => finish(wrongYearJobSteps(lines)),
   detectLateWork: lines => finish(lateWorkSteps(lines)),
   detectOpenDrafts, detectBilldayWriteoffDoubleCredit, detectMistaggedPayments, detectTruncatedLegacyLines,
   detectStatementLinesMismatch, detectUnexplainedStatementGaps, statementGaps, mapAuditDiscrepancies, trackerSourceLost, currentFlagEvidence, mapOpenFlags,
   timelineSteps, buildTimeline: input => finish(timelineSteps(input)), buildNowEntry,
   preBillSteps, preBillChecks: input => finish(preBillSteps(input))
};
