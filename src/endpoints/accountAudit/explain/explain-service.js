'use strict';
const { checkCancelled } = require('../../../utils/readCancellation');
// Account explainer: one read-only REPEATABLE READ snapshot per request, no writes.
const scope = require('../../billingEntities/entity-context');
const auditSvc = require('../account-audit-service');
const { finish, runBatches, mapRows } = require('../../../utils/cooperative');
const { auditSteps } = require('../account-audit-logic');
const { ruleError } = require('../../payments/ledger-helpers');
const logic = require('./explain-logic');
const queries = require('./explain-queries');
const flags = require('../integrity/integrity-flags');
const util = require('util');
const { timed } = require('../../../utils/phaseTiming');

const SEVERITY_RANK = { money: 0, record: 1, info: 2 };
const sumOf = (parts, pick) => logic.round2(parts.reduce((n, p) => n + Number(pick(p) || 0), 0));

// The billing period Create invoices prices: { billingDate: today, workThroughDate } (invoice/workPeriod).
const defaultPeriod = () => require('../../invoice/workPeriod').workPeriod(undefined);
// The legacy write-off gate the grid and Explain both judge a pending bill-day write-off by.
const legacyGateSetting = () => process.env.BILLING_LEGACY_WRITEOFF_GATE === 'true';

/**
 * What the Create invoices engine says for one client in the CURRENT business scope (the same
 * call the grid makes, for `period`: the grid's validated work-through date, today's by default).
 *   invoiceTotal    the statement total AFTER held credit is applied: the figure Create invoices shows;
 *   preCreditTotal  the same before held credit, the figure Account audit's balance is compared with.
 * Returns null when the engine has nothing.
 */
async function computeEngine(db, accountId, customerId, period = null) {
   const { fetchInitialQueryItems } = require('../../invoice/createInvoice/createInvoiceQueries');
   const { calculateInvoices } = require('../../invoice/createInvoice/invoiceCalculations/calculateInvoices');
   const { billingDate, workThroughDate } = period || defaultPeriod();
   const map = { [customerId]: { customer_id: customerId, showWriteOffs: false } };
   const data = await fetchInitialQueryItems(db, map, accountId, { billingDate, workThroughDate, gridOnly: true });
   const [r] = calculateInvoices([map[customerId]], data) || [];
   if (!r) return null;
   return {
      invoiceTotal: Number(r.invoiceTotal),
      preCreditTotal: Number(r.preCreditInvoiceTotal ?? r.invoiceTotal),
      outstanding: Number(r.outstandingInvoices?.outstandingInvoiceTotal || 0),
      heldCreditAvailable: Number(r.heldCreditAvailable || 0),
      heldCreditApplied: Number(r.heldCreditApplied || 0)
   };
}

/**
 * The AR view for exactly one client and one business: the balance projection Accounts Receivable
 * lists as total_outstanding (receipt-balances.readMany), not an aging search. Zero when AR does
 * not list the client. Run it inside the caller's snapshot.
 */
async function arOutstanding(db, accountId, customerId, entityId) {
   const { readMany } = require('../../payments/receipt-balances');
   const states = await readMany(db, { accountId: Number(accountId), entityId: Number(entityId), customerIds: [Number(customerId)] });
   const state = states && states[Number(customerId)];
   return logic.round2(state ? Number(state.billedCents || 0) / 100 : 0);
}

// Read one client's raw ledger rows in the CURRENT business scope.
async function readScope(db, accountId, customerId, options) {
   const [invoices, payments, writeoffs, transactions, retainers, retainerEvents] = await Promise.all([
      auditSvc.getInvoices(db, accountId, customerId), auditSvc.getPayments(db, accountId, customerId),
      auditSvc.getWriteoffs(db, accountId, customerId), auditSvc.getTransactions(db, accountId, customerId, options),
      auditSvc.getRetainers(db, accountId, customerId), auditSvc.getRetainerEvents(db, accountId, customerId)]);
   const corrections = await auditSvc.getCorrections(db, accountId, customerId);
   return { invoices, payments, writeoffs, transactions, retainers, retainerEvents, corrections };
}

function newestThrough(statements) {
   let newest, newestDay = '';
   for (const statement of statements) {
      const date = logic.day(statement.invoice_date) || '';
      if (!newest || date > newestDay || (date === newestDay && Number(statement.customer_invoice_id) > Number(newest.customer_invoice_id))) {
         newest = statement;
         newestDay = date;
      }
   }
   return newest?.end_date || null;
}

/**
 * Every unbilled line is diagnosed (the domino guard checks them all, whatever their date), but only the lines
 * today's statement would price (in_period) affect the NEXT statement. Decided from the issue's FULL group of
 * lines (build's groupLines), never from its refs, which are capped for display: a group with no priced line
 * does not affect the next statement, and one spanning the cutoff reports what the next statement would carry.
 */
function splitByPeriod(issue) {
   const group = issue.groupLines;
   if (!issue.affectsNextStatement || !Array.isArray(group)) return issue;
   // The same split the issue's wording was built from (explain-logic nextStatementOf).
   const nextStatement = logic.nextStatementOf(group);
   return nextStatement.lines ? { ...issue, nextStatement } : { ...issue, affectsNextStatement: false, outsidePeriod: true, nextStatement };
}

/**
 * All issues + the timeline slice for ONE client in ONE business (rows already loaded). `period` is the billing
 * period the engine priced, so the independent audit balance covers the same work. `requester` ({ accountId,
 * userId } of the request) fills in the account and user ids of the API routes an issue advertises.
 */
function* explainSteps({ customer, entity, rows, lines, statements, drafts, legacyGate, engine, ar = null, creditApplications = [], openFlags = [], period = null, requester = null, includeLedger = true }) {
   const entityId = entity ? entity.billing_entity_id : null;
   const where = { customerId: Number(customer.customer_id), entityId };
   const through = newestThrough(statements);
   const scoped = yield* mapRows(lines, l => ({ ...l, entity_id: l.entity_id ?? entityId, last_through: through }));
   const audit = yield* auditSteps({ customer, includeLedger, ...rows, billingDate: period ? period.billingDate : undefined, workThroughDate: period ? period.workThroughDate : undefined });
   const stm = yield* mapRows(statements, s => ({ ...s, entity_id: s.entity_id ?? entityId }));
   const wo = yield* mapRows(rows.writeoffs, w => ({ ...w, customer_id: customer.customer_id, entity_id: w.billing_entity_id ?? entityId }));
   const pay = yield* mapRows(rows.payments, p => ({ ...p, customer_id: customer.customer_id, entity_id: p.billing_entity_id ?? entityId }));
   const inv = yield* mapRows(rows.invoices, i => ({ ...i, customer_id: customer.customer_id, entity_id: i.billing_entity_id ?? entityId }));
   const gaps = { statements: stm, lines: scoped, writeoffs: wo };
   const failures = logic.statementGaps(gaps);
   const issues = logic.mapAuditDiscrepancies(audit.discrepancies, where, { payments: rows.payments, transactions: rows.transactions,
      newestStatementIds: logic.newestStatementIds(rows.invoices) });
   for (const detect of logic.lineDetectors) {
      yield;
      for (const issue of yield* detect(scoped)) issues.push(splitByPeriod(issue));
   }
   yield;
   for (const detect of [
      () => logic.detectBilldayWriteoffDoubleCredit({ ...gaps, legacyGate }), () => logic.detectMistaggedPayments({ invoices: inv, payments: pay }),
      () => logic.detectTruncatedLegacyLines(gaps, failures), () => logic.detectStatementLinesMismatch(gaps, failures),
      () => logic.detectUnexplainedStatementGaps(gaps, failures), () => logic.detectOpenDrafts(drafts)
   ]) {
      for (const issue of detect()) issues.push(issue);
      yield;
   }
   const flagsHere = (openFlags || []).filter(f => entityId == null || Number(f.billing_entity_id) === Number(entityId));
   if (flagsHere.length) {
      for (const issue of logic.mapOpenFlags(flagsHere, where, logic.currentFlagEvidence(gaps, failures), requester)) issues.push(issue);
   }
   yield;
   const { entries, unbilled } = yield* logic.timelineSteps({ audit, invoices: rows.invoices, payments: rows.payments, writeoffs: rows.writeoffs,
      lines: scoped, corrections: rows.corrections, entity, statements: stm, creditApplications });
   return { audit, issues, entries, unbilled, auditBalance: audit.totals.audit_balance, engine, ar };
}

/**
 * GET /account-audit/explain: timeline (issued statements oldest first + a "now" entry) and issues.
 * `entityId` null explains every business the client has activity in. `period` is the grid's billing period
 * (explain-router validates ?workThroughDate= with invoice/workPeriod, as Create invoices does); line eligibility
 * (in_period), the engine and the audit balance price the same period, so Explain quotes the grid's next-statement amount.
 * `userId` is the requesting user, named in the account-scoped API routes an issue advertises.
 */
async function explain(db, accountId, customerId, { entityId = null, legacyGate = legacyGateSetting(), period = null, userId = null } = {}) {
   const pricePeriod = period || defaultPeriod();
   const { customer, inputs } = await db.transaction(async trx => {
      await trx.raw('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY');
      const customer = await auditSvc.getCustomer(trx, accountId, customerId);
      if (!customer) throw ruleError('Customer not found.', 404);
      const all = await scope.entities(trx, accountId);
      const targets = entityId == null ? all : all.filter(e => Number(e.billing_entity_id) === Number(entityId));
      if (!targets.length) throw ruleError('Billing entity not found.', 404);
      const drafts = await queries.loadOpenDrafts(trx, accountId, [customerId]);
      const openFlags = await flags.listOpen(trx, accountId, [customerId]);
      // null: migration 054 is not applied (every row is history); {} : this account has no boundary (every row counts).
      const loaded = await queries.loadActivation(trx, accountId);
      const installed = loaded != null, activation = loaded || {};
      const inputs = [];
      for (const entity of targets) {
         inputs.push(await scope.run(entity.billing_entity_id, async () => {
            const rows = await readScope(trx, accountId, customerId, { explain: true });
            const flagsHere = openFlags.filter(f => Number(f.billing_entity_id) === Number(entity.billing_entity_id));
            const [lines, statements, creditApplications] = await Promise.all([
               // Every unbilled line, whatever its date: the guard checks them all. The ones the grid's
               // statement would price are marked in_period and are the only ones that move the balances.
               queries.loadLines(trx, accountId, [customerId], { entityId: entity.billing_entity_id, period: 'any',
                  pricePeriod, yearNotesOnly: true, trackerEvidence: installed && flagsHere.some(f => f.code === 'tracker_source_lost') ? 'active' : false,
                  trackerSince: activation.tracker_source_lost || null, installed }),
               queries.loadStatements(trx, accountId, [customerId], { entityId: entity.billing_entity_id, since: activation.statement_lines_mismatch || null, installed }),
               queries.loadCreditApplications(trx, accountId, [customerId], { entityId: entity.billing_entity_id })]);
            let engine = null, ar = null;
            try { engine = await trx.transaction(sp => computeEngine(sp, accountId, customerId, pricePeriod)); }
            catch (e) { checkCancelled(); console.warn(`[explain] engine balance failed for ${customerId}: ${(e.message || e).slice(0, 200)}`); }
            try { ar = await trx.transaction(sp => arOutstanding(sp, accountId, customerId, entity.billing_entity_id)); }
            catch (e) { checkCancelled(); console.warn(`[explain] AR balance failed for ${customerId}: ${(e.message || e).slice(0, 200)}`); }
            return { includeLedger: false, customer, entity, rows, lines, statements, legacyGate, engine, ar, creditApplications,
               period: pricePeriod, requester: { accountId, userId },
               openFlags: flagsHere,
               drafts: drafts.filter(d => Number(d.billing_entity_id) === Number(entity.billing_entity_id)) };
         }));
      }
      return { customer, inputs };
   });
   // All evidence is now from the same snapshot. Release the pool connection
   // before running the detectors, and release each business's rows as we go.
   const parts = [];
   for (const [i, input] of inputs.entries()) {
      parts.push({ entity: input.entity, ...await runBatches(explainSteps(input)) });
      inputs[i] = null;
   }
   return assemble({ customer, customerId, entityId, parts });
}

/**
 * Pure: merge the per-business parts into the response. Businesses with no history at all are
 * skipped; one whose only activity is held credit stays (Create invoices lists it with that credit
 * applied). The "now" balance is the engine's post-credit total; the pre-credit audit and the billed
 * AR figures sit in their own fields.
 */
function assemble({ customer, customerId, entityId = null, parts }) {
   const active = parts.filter(p => p.entries.length || p.unbilled.lines || p.issues.length || Math.abs(p.auditBalance) >= 0.01 ||
      (p.engine && (Math.abs(p.engine.heldCreditAvailable) >= 0.01 || Math.abs(p.engine.invoiceTotal) >= 0.01)) || (p.ar != null && Math.abs(p.ar) >= 0.01));
   const shown = active.length ? active : parts.slice(0, 1);
   const statementsTimeline = shown.flatMap(p => p.entries)
      .sort((a, b) => (a.date || '').localeCompare(b.date || '') || a.invoiceId - b.invoiceId);
   const unbilled = { lines: shown.reduce((n, p) => n + p.unbilled.lines, 0), hours: logic.round2(shown.reduce((n, p) => n + p.unbilled.hours, 0)),
      amount: logic.round2(shown.reduce((n, p) => n + p.unbilled.amount, 0)) };
   const engineKnown = shown.every(p => p.engine);
   const arKnown = shown.every(p => p.ar != null);
   const auditBalance = sumOf(shown, p => p.auditBalance);
   const now = logic.buildNowEntry({ unbilled,
      heldCredit: sumOf(shown, p => p.engine && p.engine.heldCreditAvailable),
      // Displayed balance = what Create invoices shows (engine, after held credit).
      balance: engineKnown ? sumOf(shown, p => p.engine.invoiceTotal) : auditBalance,
      balanceSource: engineKnown ? 'engine' : 'audit',
      preCreditBalance: engineKnown ? sumOf(shown, p => p.engine.preCreditTotal) : null,
      auditBalance,
      billedAr: arKnown ? sumOf(shown, p => p.ar) : null,
      engineOutstanding: engineKnown ? sumOf(shown, p => p.engine.outstanding) : null,
      auditOutstanding: sumOf(shown, p => p.audit.totals.outstanding_invoices) });
   now.byEntity = shown.map(p => ({ entityId: p.entity.billing_entity_id, entityName: p.entity.name,
      balance: logic.round2(p.engine ? p.engine.invoiceTotal : p.auditBalance), auditBalance: logic.round2(p.auditBalance),
      ...(p.ar != null ? { billedAr: logic.round2(p.ar) } : {}) }));
   const issues = shown.flatMap(p => p.issues.map(i => ({ ...i, entityName: p.entity.name })))
      .sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity] || b.amount - a.amount);
   return { status: 200, customerId: Number(customerId), customerName: customer.display_name || customer.customer_name || customer.business_name,
      entityId: entityId == null ? null : Number(entityId), timeline: [...statementsTimeline, now], issues,
      summary: { issues: issues.length, money: issues.filter(i => i.severity === 'money').length }, generatedAt: new Date().toISOString() };
}

/**
 * checks { count, codes } per client + business for the Create invoices grid, from two
 * queries for ALL listed rows. Returns a Map keyed `${customer_id}:${billing_entity_id}`.
 * `period` is the grid's billing period ({ billingDate, workThroughDate }), so a line the
 * statement could not include (future or out of period) never raises a warning.
 */
async function preBillChecks(db, accountId, rows, { legacyGate = legacyGateSetting(), period = null, preloaded = null } = {}) {
   let data;
   if (preloaded && preloaded.matches(db, accountId, rows, period)) {
      const loaded = await preloaded.result;
      if (!loaded.ok) throw loaded.error;
      data = loaded.data;
   } else {
      data = await timed('preBill.load', () => queries.loadPreBillRows(db, accountId, rows, { period }));
   }
   return timed('preBill.logic', () => runBatches(logic.preBillSteps({ rows, ...data, legacyGate })), { rows: rows.length });
}

// loadPreBillRows reads only each row's customer_id and billing_entity_id, in order (its scope list).
const preBillScopeKeys = rows => rows.map(r => `${r.customer_id}:${r.billing_entity_id ?? ''}`);

/**
 * Starts the pre-bill load (queries.loadPreBillRows) early, as soon as the listed clients are known, and returns a
 * handle to pass as preBillChecks({ preloaded }). The handle is used only for the SAME db, account, period and the
 * same customer/business sequence (the only row fields the load reads); otherwise preBillChecks loads again. It never
 * rejects: a load error is kept and rethrown by preBillChecks, so a handle nobody consumes (the route answered with
 * an earlier error) leaves no unhandled rejection and logs nothing.
 */
function preloadPreBillRows(db, accountId, rows, { period = null } = {}) {
   const keys = preBillScopeKeys(rows);
   const result = timed('preBill.load', () => queries.loadPreBillRows(db, accountId, rows, { period }))
      .then(data => ({ ok: true, data }), error => ({ ok: false, error }));
   const matches = (db2, accountId2, rows2, period2) => db2 === db && String(accountId2) === String(accountId) && period2 === period
      && util.isDeepStrictEqual(preBillScopeKeys(rows2), keys);
   return { result, matches };
}

module.exports = { explain, assemble, explainScope: input => finish(explainSteps(input)), preBillChecks, preloadPreBillRows, computeEngine, arOutstanding, readScope, newestThrough };
