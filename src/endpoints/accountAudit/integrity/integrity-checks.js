'use strict';
// Domino guard: after a committed financial write, re-check the client's books and
// open a flag when an invariant fails. Runs in-process, debounced per client, never
// inside the request's transaction, and never throws into a request.
const { databaseFailure } = require('../../../serverResponses/errors');
const scope = require('../../billingEntities/entity-context');
const auditSvc = require('../account-audit-service');
const { runBatches } = require('../../../utils/cooperative');
const { auditSteps } = require('../account-audit-logic');
const { asSystem } = require('../../../utils/auditContext');
const logic = require('../explain/explain-logic');
const queries = require('../explain/explain-queries');
const explainService = require('../explain/explain-service');
const flags = require('./integrity-flags');
const { createIntegrityQueue } = require('./integrity-queue');

const CODES = Object.freeze({
   THREE_VIEW: 'three_view_drift',
   WRONG_BUSINESS: 'unbilled_wrong_business_job',
   TRACKER_SOURCE: 'tracker_source_lost',
   STATEMENT_LINES: 'statement_lines_mismatch'
});
const CHECKED = Object.freeze(Object.values(CODES));
const round2 = logic.round2;

// ── invariant 1: Create invoices, Account audit and AR show the same outstanding ──
// The per-client form of scripts/drift-check.js (same three differences). All three views must
// be readable: a missing view is "not checked", never "agrees".
function threeViewDrift({ engine, audit, ar }) {
   if (!engine || !audit || ar == null) return null;
   const diffs = {
      engine_vs_audit: round2(audit.totals.audit_balance - (engine.preCreditTotal ?? engine.invoiceTotal)),
      audit_outstanding_vs_engine: round2(audit.totals.outstanding_invoices - engine.outstanding),
      ar_vs_engine: round2(ar - engine.outstanding)
   };
   if (Object.values(diffs).every(v => Math.abs(v) < 0.01)) return null;
   return { diffs, engine: round2(engine.preCreditTotal ?? engine.invoiceTotal), audit: round2(audit.totals.audit_balance), ar: round2(ar) };
}

// ── invariant 2: no unbilled billable line on a job not allowed for its business ──
function wrongBusinessFailure(lines) {
   const issue = logic.detectWrongBusinessJob(lines.filter(l => l.customer_invoice_id == null)).find(i => i.stage === 'unbilled');
   return issue ? { transactionIds: issue.refs.map(r => r.id), count: issue.refCount, amount: issue.amount } : null;
}

// ── invariant 3: tracker-sourced work created after the guard's activation keeps its source ──
// Evidence of tracker origin (tracker_link_entry_ids, see explain-queries.loadLines) is durable: a
// training example that names a REAL tracker entry (that insert is allowed to fail, so it alone is not
// enough) OR the source named by the transaction's own audited insert image. Manual work writes a
// training example with no entry and an insert image with no source, so it never counts.
// `after_branch` is true only for work created at or after this invariant's activation boundary (NULL, undated
// work with no audited insert, never counts).
function trackerSourceFailure(lines) {
   const lost = logic.trackerSourceLost(lines);
   return lost.length ? { transactionIds: lost.slice(0, 25).map(l => l.transaction_id), count: lost.length } : null;
}

// ── invariant 4: statements issued after the activation: lines plus write-offs equal charges ──
// A statement created before the boundary is loaded with after_activation=false, and one whose creation time
// nothing records with after_activation=null: statementGaps reports either as an unexplained gap for Explain,
// never as a 'mismatch', so it cannot open a flag. Each statement keeps which comparison failed (`failed`, see
// statementGaps) so Explain can describe the flag's history truthfully after the statement is repaired.
function statementLinesFailure(statements, lines, writeoffs = []) {
   const bad = logic.statementGaps({ statements, lines, writeoffs }).filter(g => g.kind === 'mismatch');
   return bad.length ? { statements: bad.slice(0, 25).map(g => ({ invoiceId: g.statement.customer_invoice_id, number: g.statement.invoice_number, gap: g.gap,
      ...(g.reason ? { reason: g.reason } : { failed: g.failed || [] }) })), count: bad.length } : null;
}

/**
 * Pure: turn the loaded facts into { failures: [{ code, detail }], checked: [code] }.
 * A code is `checked` only when everything it needs was read; an invariant whose input was
 * unavailable (engine, audit or AR view, lines, statements) is NOT checked, so a transient
 * read failure can never clear (or open) a flag for it.
 */
function evaluate({ engine, audit, ar, lines, statements, writeoffs = [] }) {
   const failures = [], checked = [];
   if (engine && audit && ar != null) {
      checked.push(CODES.THREE_VIEW);
      const drift = threeViewDrift({ engine, audit, ar });
      if (drift) failures.push({ code: CODES.THREE_VIEW, detail: drift });
   }
   if (Array.isArray(lines)) {
      checked.push(CODES.WRONG_BUSINESS, CODES.TRACKER_SOURCE);
      const wrong = wrongBusinessFailure(lines); if (wrong) failures.push({ code: CODES.WRONG_BUSINESS, detail: wrong });
      const lost = trackerSourceFailure(lines); if (lost) failures.push({ code: CODES.TRACKER_SOURCE, detail: lost });
      if (Array.isArray(statements)) {
         checked.push(CODES.STATEMENT_LINES);
         const gaps = statementLinesFailure(statements, lines, writeoffs); if (gaps) failures.push({ code: CODES.STATEMENT_LINES, detail: gaps });
      }
   }
   return { failures, checked: CHECKED.filter(c => checked.includes(c)) };
}

/**
 * Businesses to check for one client: wherever it has ledger rows (work, statements, payments,
 * write-offs, receipts, credit, obligations, correction memos, split opening balances, legacy
 * retainers) PLUS every business with an open flag (so deleting the last offending row can still
 * clear it) PLUS the businesses the triggering write named (a credit transfer or a cutover names both
 * sides). One query for the ledger tables.
 */
async function entitiesFor(db, accountId, customerId, hinted = []) {
   const { rows } = await db.raw(`
      SELECT DISTINCT e AS billing_entity_id FROM (
         SELECT public.ds2_effective_entity(account_id,'customer_transactions',transaction_id,billing_entity_id) AS e
            FROM public.customer_transactions WHERE account_id=? AND customer_id=?
         UNION ALL SELECT public.ds2_effective_entity(account_id,'customer_invoices',customer_invoice_id,billing_entity_id)
            FROM public.customer_invoices WHERE account_id=? AND customer_id=?
         UNION ALL SELECT public.ds2_effective_entity(account_id,'customer_payments',payment_id,billing_entity_id)
            FROM public.customer_payments WHERE account_id=? AND customer_id=?
         UNION ALL SELECT public.ds2_effective_entity(account_id,'customer_writeoffs',writeoff_id,billing_entity_id)
            FROM public.customer_writeoffs WHERE account_id=? AND customer_id=?
         UNION ALL SELECT billing_entity_id FROM public.payment_receipts WHERE account_id=? AND customer_id=?
         UNION ALL SELECT billing_entity_id FROM public.client_credit_lots WHERE account_id=? AND customer_id=?
         UNION ALL SELECT billing_entity_id FROM public.ar_obligations WHERE account_id=? AND customer_id=?
         UNION ALL SELECT billing_entity_id FROM public.credit_memos WHERE account_id=? AND customer_id=?
         UNION ALL SELECT billing_entity_id FROM public.billing_cutover_allocations WHERE account_id=? AND customer_id=?
         UNION ALL SELECT public.ds2_effective_entity(account_id,'customer_retainers_and_prepayments',retainer_id,billing_entity_id)
            FROM public.customer_retainers_and_prepayments WHERE account_id=? AND customer_id=?
      ) x WHERE e IS NOT NULL ORDER BY 1`, Array.from({ length: 10 }, () => [accountId, customerId]).flat());
   const open = await flags.openScopes(db, accountId, customerId);
   return [...new Set([...rows.map(r => Number(r.billing_entity_id)), ...open, ...(hinted || []).map(Number)])]
      .filter(n => Number.isInteger(n) && n > 0).sort((a, b) => a - b);
}

/**
 * Evaluate one client in one business from one read-only snapshot. Returns { failures, checked, version }:
 * `version` is the ledger version (integrity-flags.ledgerVersion) read as the snapshot's FIRST query, so it
 * names exactly the commits the evaluation saw. applyResults compares it again under the flag-write lock.
 */
async function evaluateClient(db, accountId, customerId, entityId) {
   return db.transaction(async trx => {
      await trx.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const version = await flags.ledgerVersion(trx, accountId);
      return { ...await scope.run(entityId, async () => {
         const customer = await auditSvc.getCustomer(trx, accountId, customerId);
         if (!customer) return { failures: [], checked: [] };
         const rows = await explainService.readScope(trx, accountId, customerId, { explain: true });
         const audit = await runBatches(auditSteps({ customer, ...rows, includeLedger: false }));
         // The two event-based invariants only judge work and statements created after their recorded
         // activation boundary (migration 054); the rest of the history stays visible in Explain only.
         // No activation table at all (054 not applied, loadActivation null) is not "no boundary": every row is history.
         const loaded = await queries.loadActivation(trx, accountId);
         const installed = loaded != null, activation = loaded || {};
         const [lines, statements] = await Promise.all([
            queries.loadLines(trx, accountId, [customerId], { entityId, period: 'any', yearNotesOnly: true,
               trackerEvidence: installed && 'active', trackerSince: activation.tracker_source_lost || null, installed }),
            queries.loadStatements(trx, accountId, [customerId], { entityId, since: activation.statement_lines_mismatch || null, installed })]);
         // Each read of the other two views is isolated in a savepoint; a failure leaves that view
         // null, which makes the three-view invariant "not checked" instead of "agreeing".
         let engine = null, ar = null;
         try { engine = await trx.transaction(sp => explainService.computeEngine(sp, accountId, customerId)); }
         catch (e) { console.warn(`[integrity] engine view unavailable for client ${customerId}: ${(e.message || e).slice(0, 200)}`); }
         try { ar = await trx.transaction(sp => explainService.arOutstanding(sp, accountId, customerId, entityId)); }
         catch (e) { console.warn(`[integrity] AR view unavailable for client ${customerId}: ${(e.message || e).slice(0, 200)}`); }
         return evaluate({ engine, audit, ar, lines, statements, writeoffs: rows.writeoffs.map(w => ({ ...w, customer_id: customerId, entity_id: w.billing_entity_id ?? entityId })) });
      }), version };
   });
}

// A result is discarded when a financial write committed between its snapshot and the flag write. It is
// re-evaluated at once a few times; a client written to that often gets a fresh debounced check instead.
const STALE_ATTEMPTS = 3;

/**
 * Check one client in every business it has activity in, then record the outcome as flags.
 *
 * Returns what was done even when a business failed: `created`/`cleared` hold every flag already
 * committed for the businesses that succeeded, and `errors` lists { entityId, message } for the ones
 * that did not. Flags committed here are no longer "new" on the next sweep, so dropping them with the
 * failure would hide them from the admin notification for good. Each failure is logged, never thrown.
 *
 * A stale result (a financial write committed after its snapshot, see applyResults) writes nothing and is
 * re-evaluated; after STALE_ATTEMPTS the business is listed in `stale` and a fresh check is queued.
 */
async function runClientCheck(db, accountId, customerId, { entityIds = [] } = {}) {
   const result = { accountId, customerId, created: [], cleared: [], businesses: 0, errors: [], stale: [] };
   for (const entityId of await entitiesFor(db, accountId, customerId, entityIds)) {
      try {
         let applied = null;
         for (let attempt = 0; attempt < STALE_ATTEMPTS && (!applied || applied.stale); attempt++) {
            const { failures, checked, version } = await evaluateClient(db, accountId, customerId, entityId);
            // The flag write takes the account audit lock before the customer lock, like every financial writer;
            // a system job has no request user, so the account is named here (see utils/auditContext).
            applied = await asSystem('integrity/check', () => flags.applyResults(db, { accountId, entityId, customerId, failures, checked, version }), { accountId });
         }
         if (applied.stale) {
            result.stale.push(entityId);
            module.exports.queueClientCheck(accountId, customerId, db, [entityId]);
            continue;
         }
         result.created.push(...applied.created); result.cleared.push(...applied.cleared); result.businesses++;
      } catch (error) {
         result.errors.push({ entityId, message: databaseFailure(error)?.message || String(error?.message || error).slice(0, 300) });
         console.error(`[integrity] check failed for client ${customerId} in business ${entityId}:`, error);
      }
   }
   return result;
}

// ── queueing ────────────────────────────────────────────────────────────────
let dbHandle = null;
let queue = null;
const enabled = () => process.env.NODE_ENV !== 'test' || process.env.DS2_INTEGRITY_CHECKS === 'true';
const getQueue = () => queue || (queue = createIntegrityQueue({
   run: job => runClientCheck(job.db || dbHandle, job.accountId, job.customerId, { entityIds: job.entityIds })
}));
/** Give the queue its database. Called once at startup (server.js) and by the after-commit hook. */
const useDb = db => { if (db) dbHandle = db; };

/**
 * Queue a check for a client (debounced 2 s, concurrency 1 per account). Never throws.
 * `entityIds` names the businesses the write touched; the check also visits every business with
 * ledger rows or an open flag.
 */
function queueClientCheck(accountId, customerId, db = null, entityIds = []) {
   try {
      if (!enabled()) return false;
      if (db) useDb(db);
      // The queue is given the application database at startup (server.js useDb). Without any
      // handle a check could only fail later, so say so now instead of arming it.
      if (!dbHandle) { console.warn('[integrity] no database handle yet; check not queued.'); return false; }
      return getQueue().schedule({ accountId, customerId, entityIds });
   } catch (error) { console.error('[integrity] could not queue a check:', error.message); return false; }
}

// ── nightly ─────────────────────────────────────────────────────────────────
// The sweep is off unless RUN_SCHEDULED_AUTOMATIONS is exactly 'true'. The shared switch defaults
// ON in production when the variable is unset; this job must not: it opens flags that block billing.
const nightlyEnabled = (env = process.env) => env.RUN_SCHEDULED_AUTOMATIONS === 'true';

/**
 * Inactive clients the sweep must still check: an inactive client keeps its books, so one with financial
 * activity still open is checked like an active one. Open activity is anything that can change the next
 * statement or the balance: unbilled billable work, a statement row with a balance, a receipt or held credit,
 * an AR obligation not fully applied (AR may show a balance the statement rows do not: exactly the three-view
 * drift the sweep exists to catch), an unapplied legacy payment (no statement yet; finalize stamps it onto the
 * next one), or a pending job write-off (no statement of its business created at or after it has netted it yet).
 * Plus, whatever the balance, any statement or billed work the event invariants judge: created at or after its
 * activation boundary (migration 054; statements by statement_lines_mismatch, billed work by tracker_source_lost;
 * no boundary for the code, or no creation time, counts). A settled statement can still lack its issue record.
 * Without the activation table every row is history, so those two sources are left out.
 * Over-inclusion only costs a check. Clients with an open flag are added by the caller (integrity-flags).
 */
async function inactiveWithActivity(db, accountId) {
   const loaded = await queries.loadActivation(db, accountId);
   const judged = loaded == null ? '' : `
         OR EXISTS (SELECT 1 FROM public.customer_invoices i, (SELECT ?::timestamp AS since) b WHERE i.account_id=c.account_id AND i.customer_id=c.customer_id
            AND (i.parent_invoice_id IS NULL OR i.parent_invoice_id=i.customer_invoice_id) AND (b.since IS NULL OR i.created_at IS NULL OR i.created_at >= b.since))
         OR EXISTS (SELECT 1 FROM public.customer_transactions t, (SELECT ?::timestamp AS since) b WHERE t.account_id=c.account_id AND t.customer_id=c.customer_id
            AND t.customer_invoice_id IS NOT NULL AND (b.since IS NULL OR t.created_at IS NULL OR t.created_at >= b.since))`;
   const result = await db.raw(`
      SELECT c.customer_id FROM public.customers c
      WHERE c.account_id=? AND c.is_customer_active IS NOT TRUE AND (
         EXISTS (SELECT 1 FROM public.customer_transactions t WHERE t.account_id=c.account_id AND t.customer_id=c.customer_id
            AND t.customer_invoice_id IS NULL AND t.is_transaction_billable)
         OR EXISTS (SELECT 1 FROM public.customer_invoices i WHERE i.account_id=c.account_id AND i.customer_id=c.customer_id
            AND COALESCE(i.remaining_balance_on_invoice,0) <> 0)
         OR EXISTS (SELECT 1 FROM public.payment_receipts r WHERE r.account_id=c.account_id AND r.customer_id=c.customer_id)
         OR EXISTS (SELECT 1 FROM public.client_credit_lots l WHERE l.account_id=c.account_id AND l.customer_id=c.customer_id)
         OR EXISTS (SELECT 1 FROM public.ar_obligations o WHERE o.account_id=c.account_id AND o.customer_id=c.customer_id
            AND o.amount > COALESCE((SELECT sum(a.direction*a.amount) FROM public.ar_applications a
               WHERE a.account_id=o.account_id AND a.customer_id=o.customer_id AND a.billing_entity_id=o.billing_entity_id AND a.obligation_id=o.obligation_id),0))
         OR EXISTS (SELECT 1 FROM public.customer_payments p WHERE p.account_id=c.account_id AND p.customer_id=c.customer_id
            AND p.customer_invoice_id IS NULL AND COALESCE(p.payment_amount,0) <> 0)
         OR EXISTS (SELECT 1 FROM public.customer_writeoffs w WHERE w.account_id=c.account_id AND w.customer_id=c.customer_id
            AND w.customer_invoice_id IS NULL AND NOT EXISTS (SELECT 1 FROM public.customer_invoices s
               WHERE s.account_id=w.account_id AND s.customer_id=w.customer_id AND s.billing_entity_id IS NOT DISTINCT FROM w.billing_entity_id
                 AND (s.parent_invoice_id IS NULL OR s.parent_invoice_id=s.customer_invoice_id) AND s.created_at >= w.created_at))${judged})
      ORDER BY c.customer_id`, [Number(accountId), ...(loaded == null ? [] : [loaded.statement_lines_mismatch || null, loaded.tracker_source_lost || null])]);
   return ((result && result.rows) || []).map(r => Number(r.customer_id));
}

/**
 * Check every active client of every account, plus every inactive client with financial activity or an
 * open flag, create flags, and send ONE notification per account to its admins summarizing the NEW flags.
 * Every client goes through the account's queue (runNow), so a sweep result never overlaps an after-write
 * check for the same account.
 */
async function runNightly(db, { accounts = null, queue: sweepQueue = null, check = null, notify = null, env = process.env,
   loadInternal = (...args) => require('../../timesheets/internal-customers').loadInternalCustomerIds(...args) } = {}) {
   if (!nightlyEnabled(env)) return [];
   const run = check || ((handle, accountId, customerId) => (sweepQueue || getQueue()).runNow({ accountId, customerId, db: handle }));
   const accountIds = accounts || (await db('customers').distinct('account_id')).map(r => Number(r.account_id));
   const summaries = [];
   for (const accountId of accountIds) {
      const created = []; let checked = 0, failed = 0;
      try {
         const internal = await loadInternal(db, accountId);
         const active = await db('customers').where({ account_id: accountId, is_customer_active: true }).select('customer_id').orderBy('customer_id');
         const clients = [...new Set([...active.map(r => Number(r.customer_id)), ...await inactiveWithActivity(db, accountId),
            ...await flags.openCustomers(db, accountId)])].sort((a, b) => a - b).map(customer_id => ({ customer_id }));
         for (const { customer_id: customerId } of clients) {
            if (internal.has(Number(customerId))) continue;
            try {
               const r = await run(db, accountId, Number(customerId));
               // Flags committed for the businesses that succeeded count even when another business failed.
               created.push(...r.created);
               if (r.errors && r.errors.length) { failed++; console.error(`[integrity] nightly check partly failed for client ${customerId} (${r.errors.length} business(es)); its ${r.created.length} new flag(s) are kept.`); }
               else checked++;
            } catch (e) { failed++; console.error(`[integrity] nightly check failed for client ${customerId}:`, e.message); }
         }
         if (created.length) await (notify || notifyAdmins)(db, accountId, created);
         summaries.push({ accountId, checked, failed, newFlags: created.length });
      } catch (error) { console.error(`[integrity] nightly run failed for account ${accountId}:`, error.message); summaries.push({ accountId, error: error.message }); }
   }
   return summaries;
}

async function notifyAdmins(db, accountId, created) {
   const notifications = require('../../notifications/notifications-service');
   const admins = await db('users').where({ account_id: accountId }).whereRaw("LOWER(access_level) IN ('admin','super admin')").select('user_id');
   const byCode = created.reduce((m, f) => ({ ...m, [f.code]: (m[f.code] || 0) + 1 }), {});
   return notifications.insertForUsers(db, { accountId, userIds: admins.map(a => a.user_id), type: 'integrity_flags_detected',
      title: `${created.length} new integrity flag(s) block billing`,
      body: 'Open Create invoices and use Explain this account on the flagged clients, or acknowledge a flag with a reason.',
      payload: { flags: created.map(f => ({ flagId: f.flag_id, customerId: f.customer_id, code: f.code })).slice(0, 100), byCode } });
}

module.exports = { CODES, CHECKED, threeViewDrift, wrongBusinessFailure, trackerSourceFailure, statementLinesFailure, evaluate, evaluateClient,
   runClientCheck, queueClientCheck, runNightly, nightlyEnabled, notifyAdmins, useDb, getQueue, enabled, entitiesFor, inactiveWithActivity };
